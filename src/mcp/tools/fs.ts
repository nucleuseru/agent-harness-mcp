import {
  Array as Arr,
  Effect,
  FileSystem,
  Number as Num,
  Option,
  Path,
  Schema,
  String as Str,
} from "effect";
import { Tool, Toolkit } from "effect/ai";

import { WorkspaceGuard } from "../../workspace/confinement";
import { byteLength } from "../middleware/output-policy";
import { ToolMiddleware } from "../middleware/tool-middleware";
import {
  mapToolError,
  MultimodalResult,
  type MultimodalResultType,
  ToolExecutionError,
} from "./shared";

const DEFAULT_READ_MAX_LINES = 2_000;
const DEFAULT_READ_MAX_BYTES = 50 * 1024;
const utf8Decoder = new TextDecoder("utf-8");

const ReadParams = Schema.Struct({
  path: Schema.String.annotate({
    description: "Path to the file to read (relative to workspace root or inside it)",
  }),
  offset: Schema.optional(
    Schema.Number.annotate({ description: "1-indexed line number to start reading from" }),
  ),
  limit: Schema.optional(
    Schema.Number.annotate({ description: "Maximum number of lines to read" }),
  ),
});

const WriteParams = Schema.Struct({
  path: Schema.String.annotate({
    description: "Path to the file to create or overwrite (inside workspace root)",
  }),
  content: Schema.String.annotate({ description: "Full file contents to write" }),
});

const EditParams = Schema.Struct({
  path: Schema.String.annotate({
    description: "Path to the file to edit (inside workspace root)",
  }),
  edits: Schema.Array(
    Schema.Struct({
      oldText: Schema.String.annotate({ description: "Exact text to find and replace" }),
      newText: Schema.String.annotate({ description: "Replacement text" }),
    }),
  ).annotate({ description: "List of exact text replacements to apply" }),
});

const ReadTool = Tool.make("read", {
  description:
    "Read the contents of a text or image file inside the workspace. Returns native image content for supported image formats and supports line offset/limit for large text files.",
  parameters: ReadParams,
  success: MultimodalResult,
  failure: ToolExecutionError,
})
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Idempotent, true);

const WriteTool = Tool.make("write", {
  description:
    "Create or overwrite a file inside the workspace. Creates parent directories if needed.",
  parameters: WriteParams,
  success: Schema.String,
  failure: ToolExecutionError,
})
  .annotate(Tool.Destructive, true)
  .annotate(Tool.Idempotent, true);

const EditTool = Tool.make("edit", {
  description:
    "Make precise, targeted edits to an existing file inside the workspace by replacing exact text.",
  parameters: EditParams,
  success: Schema.String,
  failure: ToolExecutionError,
}).annotate(Tool.Destructive, true);

/** @stability unstable */
export const ReadFsToolkit = Toolkit.make(ReadTool);

/** @stability unstable */
export const WriteFsToolkit = Toolkit.make(WriteTool, EditTool);

const detectImageMimeType = (bytes: Uint8Array): Option.Option<string> => {
  if (
    bytes.length >= 8 &&
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47 &&
    bytes[4] === 0x0d &&
    bytes[5] === 0x0a &&
    bytes[6] === 0x1a &&
    bytes[7] === 0x0a
  ) {
    return Option.some("image/png");
  }
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return Option.some("image/jpeg");
  }
  if (
    bytes.length >= 6 &&
    bytes[0] === 0x47 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x38
  ) {
    return Option.some("image/gif");
  }
  if (
    bytes.length >= 12 &&
    bytes[0] === 0x52 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x46 &&
    bytes[8] === 0x57 &&
    bytes[9] === 0x45 &&
    bytes[10] === 0x42 &&
    bytes[11] === 0x50
  ) {
    return Option.some("image/webp");
  }
  return Option.none();
};

const sliceTextFile = (params: {
  readonly text: string;
  readonly offset?: number | undefined;
  readonly limit?: number | undefined;
}): string => {
  const allLines = Str.split("\n")(params.text);
  const totalLines = allLines.length;
  const startIdx = Math.max(0, Math.floor((params.offset ?? 1) - 1));
  if (startIdx >= totalLines) {
    return `[Offset ${startIdx + 1} is beyond end of file (${totalLines} lines total)]`;
  }
  const maxLines =
    params.limit === undefined
      ? DEFAULT_READ_MAX_LINES
      : Num.clamp(Math.floor(params.limit), { minimum: 1, maximum: DEFAULT_READ_MAX_LINES });
  const selected: Array<string> = [];
  let usedBytes = 0;
  let truncatedByBytes = false;
  const endLimit = Math.min(totalLines, startIdx + maxLines);
  for (let i = startIdx; i < endLimit; i += 1) {
    const line = allLines[i] ?? "";
    const lineBytes = byteLength(line) + (selected.length > 0 ? 1 : 0);
    if (selected.length > 0 && usedBytes + lineBytes > DEFAULT_READ_MAX_BYTES) {
      truncatedByBytes = true;
      break;
    }
    selected.push(line);
    usedBytes += lineBytes;
  }
  const endLine = startIdx + selected.length;
  const body = Arr.join(selected, "\n");
  if (endLine < totalLines || truncatedByBytes) {
    return `${body}\n\n[Showing lines ${startIdx + 1}-${endLine} of ${totalLines}. Use offset=${endLine + 1} to continue.]`;
  }
  return body;
};

const applySequentialEdits = (
  displayPath: string,
  originalText: string,
  edits: ReadonlyArray<{ readonly oldText: string; readonly newText: string }>,
): Effect.Effect<string, ToolExecutionError> =>
  Effect.gen(function* () {
    if (edits.length === 0) {
      return yield* ToolExecutionError.make({
        tool: "edit",
        message: "edit requires at least one replacement in 'edits'",
      });
    }
    const usesCrlf = Str.includes("\r\n")(originalText);
    let current = Str.replaceAll("\r\n", "\n")(originalText);
    for (const [index, spec] of edits.entries()) {
      const oldLf = Str.replaceAll("\r\n", "\n")(spec.oldText);
      const newLf = Str.replaceAll("\r\n", "\n")(spec.newText);
      if (oldLf.length === 0) {
        return yield* ToolExecutionError.make({
          tool: "edit",
          message: `Edit #${index + 1} for '${displayPath}' has empty oldText`,
        });
      }
      const firstIdx = Str.indexOf(oldLf)(current);
      if (Option.isNone(firstIdx)) {
        return yield* ToolExecutionError.make({
          tool: "edit",
          message: `Could not find exact text for edit #${index + 1} in '${displayPath}'`,
        });
      }
      if (Option.isSome(Str.indexOf(oldLf)(Str.slice(firstIdx.value + 1)(current)))) {
        return yield* ToolExecutionError.make({
          tool: "edit",
          message: `Found multiple occurrences for edit #${index + 1} in '${displayPath}'; provide more context`,
        });
      }
      current = `${Str.slice(0, firstIdx.value)(current)}${newLf}${Str.slice(firstIdx.value + oldLf.length)(current)}`;
    }
    return usesCrlf ? Str.replaceAll("\n", "\r\n")(current) : current;
  });

/** @stability unstable */
export const ReadFsToolkitLayer = ReadFsToolkit.toLayer(
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const guard = yield* WorkspaceGuard;
    const mw = yield* ToolMiddleware;

    return ReadFsToolkit.of({
      read: mw.blocks(
        "read",
        Effect.fn("McpTools.read")(function* (
          input: typeof ReadParams.Type,
        ): Effect.fn.Return<MultimodalResultType, ToolExecutionError> {
          const mapErr = mapToolError("read");
          const safePath = yield* guard
            .resolveContainedPath(input.path)
            .pipe(Effect.mapError(mapErr));
          const bytes = yield* fs.readFile(safePath).pipe(Effect.mapError(mapErr));
          const imageMime = detectImageMimeType(bytes);
          if (Option.isSome(imageMime)) {
            return [
              { type: "text", text: `Read image file [${imageMime.value}]` },
              { type: "image", data: bytes, mimeType: imageMime.value },
            ];
          }
          const text = sliceTextFile({
            text: utf8Decoder.decode(bytes),
            offset: input.offset,
            limit: input.limit,
          });
          return [{ type: "text", text }];
        }),
      ),
    });
  }),
);

/** @stability unstable */
export const WriteFsToolkitLayer = WriteFsToolkit.toLayer(
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const pathService = yield* Path.Path;
    const guard = yield* WorkspaceGuard;
    const mw = yield* ToolMiddleware;

    return WriteFsToolkit.of({
      write: mw.text(
        "write",
        Effect.fn("McpTools.write")(function* (params: typeof WriteParams.Type) {
          const mapErr = mapToolError("write");
          const safePath = yield* guard
            .resolveContainedPath(params.path, { allowMissingLeaf: true, intent: "write" })
            .pipe(Effect.mapError(mapErr));
          yield* fs
            .makeDirectory(pathService.dirname(safePath), { recursive: true })
            .pipe(
              Effect.andThen(fs.writeFileString(safePath, params.content)),
              Effect.mapError(mapErr),
            );
          return `Successfully wrote ${byteLength(params.content)} bytes to ${params.path}.`;
        }),
        { mutated: true },
      ),
      edit: mw.text(
        "edit",
        Effect.fn("McpTools.edit")(function* (params: typeof EditParams.Type) {
          const mapErr = mapToolError("edit");
          const safePath = yield* guard
            .resolveContainedPath(params.path, { intent: "write" })
            .pipe(Effect.mapError(mapErr));
          const original = yield* fs.readFileString(safePath, "utf8").pipe(Effect.mapError(mapErr));
          const updated = yield* applySequentialEdits(params.path, original, params.edits);
          yield* fs.writeFileString(safePath, updated).pipe(Effect.mapError(mapErr));
          return `Successfully applied ${params.edits.length} edit(s) to ${params.path}.`;
        }),
        { mutated: true },
      ),
    });
  }),
);
