import { Effect, FileSystem, Path, String as Str } from "effect";

import { LspManager, type LspManagerService } from "../../lsp/manager";
import { buildRepoMap } from "../../lsp/repo-map";
import { WorkspaceGuard } from "../../workspace/confinement";
import { ToolMiddleware } from "../middleware/tool-middleware";
import { type CodeIntelParams, CodeIntelToolkit } from "./code-intel-definitions";
import { mapToolError, ToolExecutionError } from "./read-definitions";

export { CodeIntelToolkit };

const requireFilePath = Effect.fnUntraced(function* (
  guard: WorkspaceGuard["Service"],
  action: string,
  path: string | undefined,
): Effect.fn.Return<string, ToolExecutionError> {
  if (path === undefined || Str.trim(path).length === 0) {
    return yield* ToolExecutionError.make({
      tool: "code_intel",
      message: `code_intel ${action} requires 'path'`,
    });
  }
  return yield* guard.resolveContainedPath(path).pipe(Effect.mapError(mapToolError("code_intel")));
});

const requireLine = (
  action: string,
  line: number | undefined,
): Effect.Effect<number, ToolExecutionError> =>
  line !== undefined && Number.isFinite(line) && line >= 1
    ? Effect.succeed(Math.floor(line))
    : ToolExecutionError.make({
        tool: "code_intel",
        message: `code_intel ${action} requires a 1-indexed 'line'`,
      });

const handlePositionAction = (
  lsp: LspManagerService,
  safePath: string,
  params: typeof CodeIntelParams.Type,
) =>
  Effect.gen(function* () {
    const line = yield* requireLine(params.action, params.line);
    const character =
      params.character !== undefined && Number.isFinite(params.character) && params.character >= 1
        ? Math.floor(params.character)
        : 1;
    if (params.action === "definition") {
      return yield* lsp.definition({ safePath, line, character });
    }
    return yield* lsp.references({
      safePath,
      line,
      character,
      includeDeclaration: params.includeDeclaration,
    });
  }).pipe(Effect.mapError(mapToolError("code_intel")));

const handleCodeIntel = Effect.fn("McpTools.code_intel")(function* (
  deps: {
    readonly fs: FileSystem.FileSystem;
    readonly pathService: Path.Path;
    readonly guard: WorkspaceGuard["Service"];
    readonly lsp: LspManagerService;
  },
  params: typeof CodeIntelParams.Type,
): Effect.fn.Return<string, ToolExecutionError> {
  const mapErr = mapToolError("code_intel");
  if (params.action === "repo_map") {
    return yield* buildRepoMap({
      fs: deps.fs,
      pathService: deps.pathService,
      guard: deps.guard,
      lsp: deps.lsp,
      targetPath: params.path,
      limit: params.limit,
    }).pipe(Effect.mapError(mapErr));
  }
  if (params.action === "workspace_symbols") {
    if (params.query === undefined || Str.trim(params.query).length === 0) {
      return yield* ToolExecutionError.make({
        tool: "code_intel",
        message: "code_intel workspace_symbols requires 'query'",
      });
    }
    return yield* deps.lsp.workspaceSymbols(params.query).pipe(Effect.mapError(mapErr));
  }
  const safePath = yield* requireFilePath(deps.guard, params.action, params.path);
  if (params.action === "outline") {
    return yield* deps.lsp.outline(safePath).pipe(Effect.mapError(mapErr));
  }
  if (params.action === "diagnostics") {
    return yield* deps.lsp.diagnostics(safePath).pipe(Effect.mapError(mapErr));
  }
  return yield* handlePositionAction(deps.lsp, safePath, params);
});

/** @stability unstable */
export const CodeIntelToolkitLayer = CodeIntelToolkit.toLayer(
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const pathService = yield* Path.Path;
    const guard = yield* WorkspaceGuard;
    const lsp = yield* LspManager;
    const mw = yield* ToolMiddleware;
    return CodeIntelToolkit.of({
      code_intel: mw.text("code_intel", (params) =>
        handleCodeIntel({ fs, pathService, guard, lsp }, params),
      ),
    });
  }),
);
