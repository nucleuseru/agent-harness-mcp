import { Schema } from "effect";
import { Tool, Toolkit } from "effect/ai";

import { VerifyCommandSchema } from "../../workspace/verify";
import { ToolExecutionError } from "./read-definitions";

export type { ToolExecutionError };

export const WriteParams = Schema.Struct({
  path: Schema.String.annotate({
    description: "Path to the file to create or overwrite (inside workspace root)",
  }),
  content: Schema.String.annotate({
    description: "Full file contents to write",
  }),
});

export const EditParams = Schema.Struct({
  path: Schema.String.annotate({
    description: "Path to the file to edit (inside workspace root)",
  }),
  edits: Schema.Array(
    Schema.Struct({
      oldText: Schema.String.annotate({
        description: "Exact text to find and replace",
      }),
      newText: Schema.String.annotate({
        description: "Replacement text",
      }),
    }),
  ).annotate({
    description: "List of exact text replacements to apply",
  }),
});

export const MultiEditParams = Schema.Struct({
  files: Schema.Array(
    Schema.Struct({
      path: Schema.String.annotate({
        description: "Path to the file to edit (inside workspace root)",
      }),
      edits: Schema.Array(
        Schema.Struct({
          oldText: Schema.String.annotate({
            description: "Exact text to find and replace (must match uniquely)",
          }),
          newText: Schema.String.annotate({
            description: "Replacement text",
          }),
        }),
      ).annotate({
        description: "Non-overlapping exact replacements to apply to this file",
      }),
    }),
  ).annotate({
    description:
      "List of files and targeted edits to validate and apply atomically (all succeed or none are written)",
  }),
});

export const MoveFileParams = Schema.Struct({
  source: Schema.String.annotate({
    description: "Existing file or directory path inside the workspace",
  }),
  destination: Schema.String.annotate({
    description: "Target file or directory path inside the workspace",
  }),
  overwrite: Schema.optional(
    Schema.Boolean.annotate({
      description: "Whether to overwrite an existing destination (defaults to false)",
    }),
  ),
});

export const DeleteFileParams = Schema.Struct({
  path: Schema.String.annotate({
    description: "File or directory path to delete inside the workspace",
  }),
  recursive: Schema.optional(
    Schema.Boolean.annotate({
      description: "Must be true to delete directories recursively (defaults to false)",
    }),
  ),
});

export const VerifyParams = Schema.Struct({
  checks: Schema.optional(
    Schema.Array(Schema.String).annotate({
      description:
        "Optional subset of configured or auto-detected check names to run (e.g. ['typecheck', 'test'])",
    }),
  ),
  commands: Schema.optional(
    Schema.Array(VerifyCommandSchema).annotate({
      description:
        "Optional explicit list of named shell commands to run instead of auto-detected checks",
    }),
  ),
  failFast: Schema.optional(
    Schema.Boolean.annotate({
      description: "Stop after the first failed check (defaults to false)",
    }),
  ),
  timeoutSeconds: Schema.optional(
    Schema.Number.annotate({
      description: "Per-check timeout in seconds (defaults to 120)",
    }),
  ),
  includePassingOutput: Schema.optional(
    Schema.Boolean.annotate({
      description:
        "Include output logs for passing checks as well as failed ones (defaults to false)",
    }),
  ),
  affected: Schema.optional(
    Schema.Boolean.annotate({
      description:
        "Run Vitest-backed test checks in --changed mode for modified files only (defaults to false)",
    }),
  ),
  saveArtifact: Schema.optional(
    Schema.Union([Schema.Boolean, Schema.String]).annotate({
      description:
        "Save the full verification report under .harness/artifacts/ (pass true or a custom artifact name) for 0-token task/progress linking",
    }),
  ),
});

export const BashParams = Schema.Struct({
  command: Schema.String.annotate({
    description: "Shell command to execute in the workspace root",
  }),
  timeout: Schema.optional(
    Schema.Number.annotate({
      description: "Optional timeout in seconds",
    }),
  ),
});

/** @stability unstable */
export const WriteTool = Tool.make("write", {
  description:
    "Create or overwrite a file inside the workspace. Creates parent directories if needed.",
  parameters: WriteParams,
  success: Schema.String,
  failure: ToolExecutionError,
})
  .annotate(Tool.Destructive, true)
  .annotate(Tool.Idempotent, true);

/** @stability unstable */
export const EditTool = Tool.make("edit", {
  description:
    "Make precise, targeted edits to an existing file inside the workspace by replacing exact text.",
  parameters: EditParams,
  success: Schema.String,
  failure: ToolExecutionError,
}).annotate(Tool.Destructive, true);

/** @stability unstable */
export const MultiEditTool = Tool.make("multi_edit", {
  description:
    "Atomically validate and apply targeted text replacements across multiple files in one call, returning unified diffs. Rolls back if any write fails.",
  parameters: MultiEditParams,
  success: Schema.String,
  failure: ToolExecutionError,
}).annotate(Tool.Destructive, true);

/** @stability unstable */
export const MoveFileTool = Tool.make("move_file", {
  description:
    "Move or rename a file or directory inside the workspace. Creates destination parent directories if needed.",
  parameters: MoveFileParams,
  success: Schema.String,
  failure: ToolExecutionError,
}).annotate(Tool.Destructive, true);

/** @stability unstable */
export const DeleteFileTool = Tool.make("delete_file", {
  description:
    "Delete a file or directory inside the workspace. Requires recursive=true for directories and never allows deleting the workspace root.",
  parameters: DeleteFileParams,
  success: Schema.String,
  failure: ToolExecutionError,
}).annotate(Tool.Destructive, true);

/** @stability unstable */
export const VerifyTool = Tool.make("verify", {
  description:
    "Run project verification checks (typecheck, lint, format:check, test, or .harness/config.json / explicit commands) in a single call and return a structured pass/fail report.",
  parameters: VerifyParams,
  success: Schema.String,
  failure: ToolExecutionError,
}).annotate(Tool.OpenWorld, true);

/** @stability unstable */
export const BashTool = Tool.make("bash", {
  description: "Execute a bash command with working directory set to the workspace root.",
  parameters: BashParams,
  success: Schema.String,
  failure: ToolExecutionError,
})
  .annotate(Tool.Destructive, true)
  .annotate(Tool.OpenWorld, true);

/** @stability unstable */
export const WriteToolkit = Toolkit.make(
  WriteTool,
  EditTool,
  MultiEditTool,
  MoveFileTool,
  DeleteFileTool,
  VerifyTool,
  BashTool,
);
