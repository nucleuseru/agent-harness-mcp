import {
  createFindTool,
  createGrepTool,
  createLsTool,
  createReadTool,
} from "@earendil-works/pi-coding-agent";
import { Array as Arr, Effect, Option, Path, String as Str } from "effect";

import { WorkspaceGuard } from "../../workspace/confinement";
import {
  type ExecutableAgentTool,
  executeAgentTool,
  executeRawAgentTool,
  toMultimodalBlocks,
} from "./agent-tool-adapter";
import {
  type FindParams,
  type GrepParams,
  type LsParams,
  type MultimodalResultType,
  type ReadManyParams,
  ReadOnlyToolkit,
  type ReadParams,
  ToolExecutionError,
} from "./read-definitions";

export { ReadOnlyToolkit, ToolExecutionError };

const filterConfinedFindOutput = Effect.fnUntraced(function* (
  pathService: Path.Path,
  guard: WorkspaceGuard["Service"],
  searchBaseDir: string,
  rawOutput: string,
) {
  if (rawOutput === "No files found matching pattern" || Str.trim(rawOutput).length === 0) {
    return rawOutput;
  }

  const noticeIndexOption = Str.lastIndexOf("\n\n[")(rawOutput);
  const body = Option.isNone(noticeIndexOption)
    ? rawOutput
    : Str.slice(0, noticeIndexOption.value)(rawOutput);
  const notice = Option.isNone(noticeIndexOption)
    ? ""
    : Str.slice(noticeIndexOption.value)(rawOutput);
  const rawLines = Arr.filter(Str.split("\n")(body), (line) => Str.trim(line).length > 0);

  const checks = yield* Effect.forEach(
    rawLines,
    (line) =>
      guard.resolveContainedPath(pathService.resolve(searchBaseDir, line)).pipe(
        Effect.asSome,
        Effect.orElseSucceed(() => Option.none<string>()),
      ),
    { concurrency: 16 },
  );

  const safeLines = Arr.getSomes(checks);
  return safeLines.length === 0
    ? "No files found matching pattern"
    : `${Arr.join(safeLines, "\n")}${notice}`;
});

const readBatchEntry = (
  readTool: ExecutableAgentTool<typeof ReadParams.Type>,
  guard: WorkspaceGuard["Service"],
  file: typeof ReadParams.Type,
): Effect.Effect<ReadonlyArray<MultimodalResultType[number]>> =>
  executeRawAgentTool({
    toolName: "read_many",
    agentTool: readTool,
    guard,
    params: file,
    pathToCheck: file.path,
  }).pipe(
    Effect.flatMap(toMultimodalBlocks),
    Effect.map((converted): ReadonlyArray<MultimodalResultType[number]> => {
      const header = `=== ${file.path} ===`;
      const first = converted[0];
      if (first !== undefined && first.type === "text") {
        return [{ type: "text", text: `${header}\n${first.text}` }, ...converted.slice(1)];
      }
      return [{ type: "text", text: header }, ...converted];
    }),
    Effect.catch((error) =>
      Effect.succeed<ReadonlyArray<MultimodalResultType[number]>>([
        { type: "text", text: `=== ${file.path} ===\n[Error: ${error.message}]` },
      ]),
    ),
  );

const coalesceMultimodalBlocks = (
  blocks: ReadonlyArray<MultimodalResultType[number]>,
): MultimodalResultType => {
  const textParts: Array<string> = [];
  const imageBlocks: Array<MultimodalResultType[number]> = [];
  for (const block of blocks) {
    if (block.type === "text") {
      textParts.push(block.text);
    } else {
      imageBlocks.push(block);
    }
  }
  return textParts.length > 0
    ? [{ type: "text", text: Arr.join(textParts, "\n\n") }, ...imageBlocks]
    : imageBlocks;
};

const makeReadManyHandler = (
  readTool: ExecutableAgentTool<typeof ReadParams.Type>,
  guard: WorkspaceGuard["Service"],
) =>
  Effect.fn("McpTools.read_many")(function* (params: typeof ReadManyParams.Type) {
    if (params.files.length === 0) {
      return yield* ToolExecutionError.make({
        tool: "read_many",
        message: "read_many requires at least one file entry",
      });
    }

    for (const file of params.files) {
      yield* guard
        .resolveContainedPath(file.path, { allowMissingLeaf: true })
        .pipe(
          Effect.mapError((error) =>
            ToolExecutionError.make({ tool: "read_many", message: error.message }),
          ),
        );
    }

    const perFileBlocks = yield* Effect.forEach(
      params.files,
      (file) => readBatchEntry(readTool, guard, file),
      { concurrency: 4 },
    );

    return coalesceMultimodalBlocks(perFileBlocks.flat());
  });

const makeFindHandler = (
  pathService: Path.Path,
  findTool: ExecutableAgentTool<typeof FindParams.Type>,
  guard: WorkspaceGuard["Service"],
) =>
  Effect.fn("McpTools.find")(function* (params: typeof FindParams.Type) {
    yield* guard
      .assertFindPattern(params.pattern)
      .pipe(
        Effect.mapError((error) =>
          ToolExecutionError.make({ tool: "find", message: error.message }),
        ),
      );

    const searchBaseDir =
      params.path === undefined
        ? guard.rootRealPath
        : yield* guard
            .resolveContainedPath(params.path)
            .pipe(
              Effect.mapError((error) =>
                ToolExecutionError.make({ tool: "find", message: error.message }),
              ),
            );

    const rawOutput = yield* executeAgentTool({
      toolName: "find",
      agentTool: findTool,
      guard,
      params,
    });
    return yield* filterConfinedFindOutput(pathService, guard, searchBaseDir, rawOutput);
  });

/** @stability unstable */
export const makeReadOnlyHandlers = (params: {
  readonly guard: WorkspaceGuard["Service"];
  readonly pathService: Path.Path;
}) => {
  const { guard, pathService } = params;
  const readTool = createReadTool(guard.rootRealPath, { operations: guard.operations.read });
  const grepTool = createGrepTool(guard.rootRealPath, { operations: guard.operations.grep });
  const findTool = createFindTool(guard.rootRealPath);
  const lsTool = createLsTool(guard.rootRealPath, { operations: guard.operations.ls });

  return {
    read: Effect.fn("McpTools.read")(function* (input: typeof ReadParams.Type) {
      const content = yield* executeRawAgentTool({
        toolName: "read",
        agentTool: readTool,
        guard,
        params: input,
        pathToCheck: input.path,
      });
      return yield* toMultimodalBlocks(content);
    }),
    read_many: makeReadManyHandler(readTool, guard),
    grep: Effect.fn("McpTools.grep")(function* (input: typeof GrepParams.Type) {
      return yield* executeAgentTool({
        toolName: "grep",
        agentTool: grepTool,
        guard,
        params: input,
        pathToCheck: input.path,
      });
    }),
    find: makeFindHandler(pathService, findTool, guard),
    ls: Effect.fn("McpTools.ls")(function* (input: typeof LsParams.Type) {
      return yield* executeAgentTool({
        toolName: "ls",
        agentTool: lsTool,
        guard,
        params: input,
        pathToCheck: input.path,
      });
    }),
  };
};

/** @stability unstable */
export const ReadOnlyToolkitLayer = ReadOnlyToolkit.toLayer(
  Effect.gen(function* () {
    const guard = yield* WorkspaceGuard;
    const pathService = yield* Path.Path;
    return ReadOnlyToolkit.of(makeReadOnlyHandlers({ guard, pathService }));
  }),
);
