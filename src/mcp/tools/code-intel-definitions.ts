import { Schema } from "effect";
import { Tool, Toolkit } from "effect/ai";

import { ToolExecutionError } from "./read-definitions";

export const CodeIntelParams = Schema.Struct({
  action: Schema.Literals([
    "outline",
    "definition",
    "references",
    "diagnostics",
    "workspace_symbols",
    "repo_map",
  ]).annotate({
    description:
      "Code intelligence operation: outline (file symbols), definition (go-to-definition), references (find references), diagnostics (LSP + oxlint), workspace_symbols (symbol search), or repo_map (structural repo overview)",
  }),
  path: Schema.optional(
    Schema.String.annotate({
      description:
        "Workspace-relative file path (required for outline, definition, references, diagnostics; optional directory/file scope for repo_map)",
    }),
  ),
  line: Schema.optional(
    Schema.Number.annotate({
      description: "1-indexed line number (required for definition and references)",
    }),
  ),
  character: Schema.optional(
    Schema.Number.annotate({
      description:
        "1-indexed column number (optional for definition and references; defaults to 1)",
    }),
  ),
  includeDeclaration: Schema.optional(
    Schema.Boolean.annotate({
      description: "Include the symbol declaration in references (defaults to true)",
    }),
  ),
  query: Schema.optional(
    Schema.String.annotate({
      description: "Search query string (required for workspace_symbols)",
    }),
  ),
  limit: Schema.optional(
    Schema.Number.annotate({
      description: "Maximum files to include in repo_map (default 40, max 100)",
    }),
  ),
});

/** @stability unstable */
export const CodeIntelTool = Tool.make("code_intel", {
  description:
    "Navigate and inspect code using TypeScript 7 native LSP and structural indexing: file outlines, go-to-definition, find references, diagnostics, workspace symbols, and repo maps.",
  parameters: CodeIntelParams,
  success: Schema.String,
  failure: ToolExecutionError,
})
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Idempotent, true);

/** @stability unstable */
export const CodeIntelToolkit = Toolkit.make(CodeIntelTool);
