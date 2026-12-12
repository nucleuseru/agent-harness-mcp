import { Schema } from "effect";
import { Tool, Toolkit } from "effect/ai";

export class ToolExecutionError extends Schema.TaggedError<ToolExecutionError>()(
  "ToolExecutionError",
  {
    tool: Schema.String,
    message: Schema.String,
  },
) {}

export const mapToolError =
  (tool: string) =>
  (error: { readonly message: string }): ToolExecutionError =>
    ToolExecutionError.make({ tool, message: error.message });

export const TextBlockSchema = Schema.Struct({
  type: Schema.Literal("text"),
  text: Schema.String,
});

export const ImageBlockSchema = Schema.Struct({
  type: Schema.Literal("image"),
  data: Schema.Uint8ArrayFromBase64,
  mimeType: Schema.String,
});

export const MultimodalResult = Schema.Array(Schema.Union([TextBlockSchema, ImageBlockSchema]));
export type MultimodalResultType = typeof MultimodalResult.Type;

export const ReadParams = Schema.Struct({
  path: Schema.String.annotate({
    description: "Path to the file to read (relative to workspace root or inside it)",
  }),
  offset: Schema.optional(
    Schema.Number.annotate({
      description: "1-indexed line number to start reading from",
    }),
  ),
  limit: Schema.optional(
    Schema.Number.annotate({
      description: "Maximum number of lines to read",
    }),
  ),
});

export const ReadManyParams = Schema.Struct({
  files: Schema.Array(
    Schema.Struct({
      path: Schema.String.annotate({
        description: "Path to the file to read (relative to workspace root or inside it)",
      }),
      offset: Schema.optional(
        Schema.Number.annotate({
          description: "1-indexed line number to start reading from",
        }),
      ),
      limit: Schema.optional(
        Schema.Number.annotate({
          description: "Maximum number of lines to read",
        }),
      ),
    }),
  ).annotate({
    description: "List of files (with optional line slices) to read in a single batch call",
  }),
});

export const GrepParams = Schema.Struct({
  pattern: Schema.String.annotate({
    description: "Search pattern (regex by default, or literal string if literal=true)",
  }),
  path: Schema.optional(
    Schema.String.annotate({
      description: "Directory or file to search (defaults to workspace root)",
    }),
  ),
  glob: Schema.optional(
    Schema.String.annotate({
      description: "Filter files by glob pattern (e.g. '*.ts')",
    }),
  ),
  ignoreCase: Schema.optional(
    Schema.Boolean.annotate({
      description: "Case-insensitive search",
    }),
  ),
  literal: Schema.optional(
    Schema.Boolean.annotate({
      description: "Treat pattern as a literal string instead of a regex",
    }),
  ),
  context: Schema.optional(
    Schema.Number.annotate({
      description: "Number of context lines before and after each match",
    }),
  ),
  limit: Schema.optional(
    Schema.Number.annotate({
      description: "Maximum number of matches to return",
    }),
  ),
});

export const FindParams = Schema.Struct({
  pattern: Schema.String.annotate({
    description: "Glob pattern to match files (e.g. '**/*.ts')",
  }),
  path: Schema.optional(
    Schema.String.annotate({
      description: "Directory to search in (defaults to workspace root)",
    }),
  ),
  limit: Schema.optional(
    Schema.Number.annotate({
      description: "Maximum number of results to return",
    }),
  ),
});

export const LsParams = Schema.Struct({
  path: Schema.optional(
    Schema.String.annotate({
      description: "Directory to list (defaults to workspace root)",
    }),
  ),
  limit: Schema.optional(
    Schema.Number.annotate({
      description: "Maximum number of entries to return",
    }),
  ),
});

/** @stability unstable */
export const ReadTool = Tool.make("read", {
  description:
    "Read the contents of a text or image file inside the workspace. Returns native image content for supported image formats and supports line offset/limit for large text files.",
  parameters: ReadParams,
  success: MultimodalResult,
  failure: ToolExecutionError,
})
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Idempotent, true);

/** @stability unstable */
export const ReadManyTool = Tool.make("read_many", {
  description:
    "Read multiple files (text or images, with optional line offsets/limits) in a single call to reduce round-trips.",
  parameters: ReadManyParams,
  success: MultimodalResult,
  failure: ToolExecutionError,
})
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Idempotent, true);

/** @stability unstable */
export const GrepTool = Tool.make("grep", {
  description: "Search file contents for a pattern inside the workspace (respects .gitignore).",
  parameters: GrepParams,
  success: Schema.String,
  failure: ToolExecutionError,
})
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Idempotent, true);

/** @stability unstable */
export const FindTool = Tool.make("find", {
  description: "Find files matching a glob pattern inside the workspace (respects .gitignore).",
  parameters: FindParams,
  success: Schema.String,
  failure: ToolExecutionError,
})
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Idempotent, true);

/** @stability unstable */
export const LsTool = Tool.make("ls", {
  description: "List directory contents inside the workspace.",
  parameters: LsParams,
  success: Schema.String,
  failure: ToolExecutionError,
})
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Idempotent, true);

/** @stability unstable */
export const ReadOnlyToolkit = Toolkit.make(ReadTool, ReadManyTool, GrepTool, FindTool, LsTool);
