import { randomUUID } from "node:crypto";
import * as path from "node:path";

import {
  createFindTool,
  createGrepTool,
  createLsTool,
  createReadTool,
} from "@earendil-works/pi-coding-agent";
import { Effect, Option, Predicate } from "effect";
import type { McpSchema } from "effect/ai";

import type { WorkspaceGuard } from "../workspace/confinement";
import {
  type FindParams,
  type GrepParams,
  type LsParams,
  type MultimodalResultType,
  type ReadManyParams,
  type ReadParams,
  ToolExecutionError,
} from "./read-tool-definitions";

export interface RawToolContentBlock {
  readonly type: string;
  readonly text?: string;
  readonly data?: string;
  readonly mimeType?: string;
}

export interface ExecutableAgentTool<P> {
  execute(
    toolCallId: string,
    params: P,
    signal?: AbortSignal,
  ): Promise<{
    readonly content: ReadonlyArray<RawToolContentBlock>;
  }>;
}

const stripUndefined = <P extends Record<string, unknown>>(params: P): P => {
  const cleaned: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined) {
      cleaned[key] = value;
    }
  }
  return cleaned as P;
};

const formatUnknownError = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

export const toMultimodalBlocks = (
  content: ReadonlyArray<RawToolContentBlock>,
): MultimodalResultType => {
  const blocks: Array<MultimodalResultType[number]> = [];
  for (const block of content) {
    if (block.type === "text" && Predicate.isString(block.text)) {
      blocks.push({ type: "text", text: block.text });
    } else if (
      block.type === "image" &&
      Predicate.isString(block.data) &&
      Predicate.isString(block.mimeType)
    ) {
      blocks.push({ type: "image", data: block.data, mimeType: block.mimeType });
    }
  }
  return blocks;
};

export const formatTextResultContent = (content: ReadonlyArray<RawToolContentBlock>): string => {
  const parts: Array<string> = [];
  for (const block of content) {
    if (block.type === "text" && Predicate.isString(block.text)) {
      parts.push(block.text);
    } else if (block.type === "image") {
      parts.push(`[image: ${block.mimeType ?? "unknown"}]`);
    }
  }
  return parts.join("\n");
};

export const toMcpContentBlocks = (
  blocks: MultimodalResultType,
): McpSchema.CallToolResult["content"] =>
  blocks.map((block) =>
    block.type === "text"
      ? { type: "text", text: block.text }
      : {
          type: "image",
          data: new Uint8Array(Buffer.from(block.data, "base64")),
          mimeType: block.mimeType,
        },
  );

export const executeRawAgentTool = <P extends Record<string, unknown>>(
  toolName: string,
  agentTool: ExecutableAgentTool<P>,
  guard: WorkspaceGuard["Service"],
  params: P,
  options?: { readonly pathToCheck?: string | undefined; readonly allowMissingLeaf?: boolean },
): Effect.Effect<ReadonlyArray<RawToolContentBlock>, ToolExecutionError> =>
  Effect.gen(function* () {
    if (options?.pathToCheck !== undefined) {
      yield* guard
        .resolveContainedPath(options.pathToCheck, {
          allowMissingLeaf: options.allowMissingLeaf ?? false,
        })
        .pipe(
          Effect.mapError(
            (error) => new ToolExecutionError({ tool: toolName, message: error.message }),
          ),
        );
    }

    const controller = new AbortController();
    const cleanedParams = stripUndefined(params);
    const result = yield* Effect.tryPromise({
      try: () => agentTool.execute(randomUUID(), cleanedParams, controller.signal),
      catch: (error) =>
        new ToolExecutionError({ tool: toolName, message: formatUnknownError(error) }),
    }).pipe(Effect.onInterrupt(() => Effect.sync(() => controller.abort())));

    return result.content;
  });

export const executeAgentTool = <P extends Record<string, unknown>>(
  toolName: string,
  agentTool: ExecutableAgentTool<P>,
  guard: WorkspaceGuard["Service"],
  params: P,
  options?: { readonly pathToCheck?: string | undefined; readonly allowMissingLeaf?: boolean },
): Effect.Effect<string, ToolExecutionError> =>
  executeRawAgentTool(toolName, agentTool, guard, params, options).pipe(
    Effect.map(formatTextResultContent),
  );

const filterConfinedFindOutput = Effect.fnUntraced(function* (
  guard: WorkspaceGuard["Service"],
  searchBaseDir: string,
  rawOutput: string,
) {
  if (rawOutput === "No files found matching pattern" || rawOutput.trim().length === 0) {
    return rawOutput;
  }

  const noticeIndex = rawOutput.lastIndexOf("\n\n[");
  const body = noticeIndex === -1 ? rawOutput : rawOutput.slice(0, noticeIndex);
  const notice = noticeIndex === -1 ? "" : rawOutput.slice(noticeIndex);
  const rawLines = body.split("\n").filter((line) => line.trim().length > 0);

  const checks = yield* Effect.forEach(
    rawLines,
    (line) =>
      guard.resolveContainedPath(path.resolve(searchBaseDir, line)).pipe(
        Effect.as(Option.some(line)),
        Effect.catch(() => Effect.succeed(Option.none<string>())),
      ),
    { concurrency: 16 },
  );

  const safeLines = checks.filter((entry) => Option.isSome(entry)).map((entry) => entry.value);
  return safeLines.length === 0
    ? "No files found matching pattern"
    : `${safeLines.join("\n")}${notice}`;
});

const readBatchEntry = (
  readTool: ExecutableAgentTool<typeof ReadParams.Type>,
  guard: WorkspaceGuard["Service"],
  file: typeof ReadParams.Type,
): Effect.Effect<ReadonlyArray<MultimodalResultType[number]>> =>
  executeRawAgentTool("read_many", readTool, guard, file, { pathToCheck: file.path }).pipe(
    Effect.map((content): ReadonlyArray<MultimodalResultType[number]> => {
      const converted = toMultimodalBlocks(content);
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
    ? [{ type: "text", text: textParts.join("\n\n") }, ...imageBlocks]
    : imageBlocks;
};

const makeReadManyHandler = (
  readTool: ExecutableAgentTool<typeof ReadParams.Type>,
  guard: WorkspaceGuard["Service"],
) =>
  Effect.fn("McpTools.read_many")(function* (params: typeof ReadManyParams.Type) {
    if (params.files.length === 0) {
      return yield* new ToolExecutionError({
        tool: "read_many",
        message: "read_many requires at least one file entry",
      });
    }

    for (const file of params.files) {
      yield* guard
        .resolveContainedPath(file.path, { allowMissingLeaf: true })
        .pipe(
          Effect.mapError(
            (error) => new ToolExecutionError({ tool: "read_many", message: error.message }),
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
  findTool: ExecutableAgentTool<typeof FindParams.Type>,
  guard: WorkspaceGuard["Service"],
) =>
  Effect.fn("McpTools.find")(function* (params: typeof FindParams.Type) {
    yield* guard
      .assertFindPattern(params.pattern)
      .pipe(
        Effect.mapError(
          (error) => new ToolExecutionError({ tool: "find", message: error.message }),
        ),
      );

    const searchBaseDir =
      params.path === undefined
        ? guard.rootRealPath
        : yield* guard
            .resolveContainedPath(params.path)
            .pipe(
              Effect.mapError(
                (error) => new ToolExecutionError({ tool: "find", message: error.message }),
              ),
            );

    const rawOutput = yield* executeAgentTool("find", findTool, guard, params);
    return yield* filterConfinedFindOutput(guard, searchBaseDir, rawOutput);
  });

export const makeReadOnlyHandlers = (guard: WorkspaceGuard["Service"]) => {
  const readTool = createReadTool(guard.rootRealPath, { operations: guard.operations.read });
  const grepTool = createGrepTool(guard.rootRealPath, { operations: guard.operations.grep });
  const findTool = createFindTool(guard.rootRealPath);
  const lsTool = createLsTool(guard.rootRealPath, { operations: guard.operations.ls });

  return {
    read: Effect.fn("McpTools.read")(function* (params: typeof ReadParams.Type) {
      const content = yield* executeRawAgentTool("read", readTool, guard, params, {
        pathToCheck: params.path,
      });
      return toMultimodalBlocks(content);
    }),
    read_many: makeReadManyHandler(readTool, guard),
    grep: Effect.fn("McpTools.grep")(function* (params: typeof GrepParams.Type) {
      return yield* executeAgentTool("grep", grepTool, guard, params, { pathToCheck: params.path });
    }),
    find: makeFindHandler(findTool, guard),
    ls: Effect.fn("McpTools.ls")(function* (params: typeof LsParams.Type) {
      return yield* executeAgentTool("ls", lsTool, guard, params, { pathToCheck: params.path });
    }),
  };
};
