import { createEditTool, createWriteTool } from "@earendil-works/pi-coding-agent";
import { Array as Arr, Effect, type FileSystem, Option, type Path } from "effect";

import { applyAtomicMultiEdit } from "../../fs/multi-edit";
import type { ShadowCheckpointService } from "../../git/shadow-checkpoint";
import type { EditDiagnosticInput, LspDiagnostic, LspManagerService } from "../../lsp/manager";
import type { WorkspaceGuard } from "../../workspace/confinement";
import type { FileFingerprints } from "../../workspace/file-fingerprints";
import type { ToolMiddleware } from "../middleware/tool-middleware";
import { type ExecutableAgentTool, executeAgentTool } from "./agent-tool-adapter";
import type {
  DeleteFileParams,
  EditParams,
  MoveFileParams,
  MultiEditParams,
  ToolExecutionError,
  WriteParams,
} from "./write-definitions";

interface MutationDeps {
  readonly guard: WorkspaceGuard["Service"];
  readonly fs: FileSystem.FileSystem;
  readonly pathService: Path.Path;
  readonly middleware: ToolMiddleware["Service"];
  readonly fingerprints: FileFingerprints["Service"];
  readonly checkpoints: Option.Option<ShadowCheckpointService>;
  readonly lsp: Option.Option<LspManagerService>;
  readonly mapError: (tool: string) => (error: { readonly message: string }) => ToolExecutionError;
}

const maybeAutoCheckpoint = (
  checkpoints: Option.Option<ShadowCheckpointService>,
  reason: string,
): Effect.Effect<void> =>
  Option.isSome(checkpoints)
    ? checkpoints.value.autoCheckpoint(reason).pipe(Effect.asVoid)
    : Effect.void;

const capturePreEditSnapshot = Effect.fnUntraced(function* (
  fs: FileSystem.FileSystem,
  lsp: Option.Option<LspManagerService>,
  safePaths: ReadonlyArray<string>,
) {
  const prevTexts = yield* Effect.forEach(
    safePaths,
    (safePath) =>
      fs.readFileString(safePath, "utf8").pipe(
        Effect.option,
        Effect.map((opt) => [safePath, opt] as const),
      ),
    { concurrency: 4 },
  );
  const preOxlint = Option.isSome(lsp)
    ? yield* lsp.value.capturePreEditOxlint(safePaths)
    : new Map<string, ReadonlyArray<LspDiagnostic>>();
  return { prevMap: new Map(prevTexts), preOxlint };
});

const appendPostEditDiagnostics = Effect.fnUntraced(function* (params: {
  readonly fs: FileSystem.FileSystem;
  readonly lsp: Option.Option<LspManagerService>;
  readonly safePaths: ReadonlyArray<string>;
  readonly prevMap: ReadonlyMap<string, Option.Option<string>>;
  readonly preOxlint: ReadonlyMap<string, ReadonlyArray<LspDiagnostic>>;
  readonly baseText: string;
}) {
  if (Option.isNone(params.lsp) || params.safePaths.length === 0) {
    return params.baseText;
  }
  const edits: Array<EditDiagnosticInput> = [];
  for (const safePath of params.safePaths) {
    const currentOpt = yield* params.fs.readFileString(safePath, "utf8").pipe(Effect.option);
    if (Option.isNone(currentOpt)) {
      continue;
    }
    const prevOpt = params.prevMap.get(safePath);
    edits.push({
      safePath,
      previousText: prevOpt === undefined ? undefined : Option.getOrUndefined(prevOpt),
      currentText: currentOpt.value,
      preOxlint: params.preOxlint.get(safePath),
    });
  }
  const diags = yield* params.lsp.value.afterEdit(edits);
  return Option.isSome(diags) ? `${params.baseText}\n\n${diags.value}` : params.baseText;
});

const assertPathFreshness = (params: {
  readonly guard: WorkspaceGuard["Service"];
  readonly fingerprints: FileFingerprints["Service"];
  readonly targetPath: string;
}) =>
  params.guard.resolveContainedPath(params.targetPath, { allowMissingLeaf: true }).pipe(
    Effect.flatMap((safe) =>
      params.fingerprints.assertFresh(safe, params.targetPath, { allowMissing: true }),
    ),
    Effect.catchTag("WorkspacePathError", () => Effect.void),
  );

const makePathMutationHandlers = ({
  guard,
  pathService,
  middleware: mw,
  fingerprints,
  checkpoints,
  mapError,
}: MutationDeps) => ({
  move_file: mw.text(
    "move_file",
    Effect.fn("McpTools.move_file")(function* (params: typeof MoveFileParams.Type) {
      yield* assertPathFreshness({ guard, fingerprints, targetPath: params.source }).pipe(
        Effect.mapError(mapError("move_file")),
      );
      if (params.overwrite === true) {
        yield* assertPathFreshness({ guard, fingerprints, targetPath: params.destination }).pipe(
          Effect.mapError(mapError("move_file")),
        );
      }
      const result = yield* guard
        .movePath(params.source, params.destination, { overwrite: params.overwrite ?? false })
        .pipe(Effect.mapError(mapError("move_file")));
      yield* fingerprints.forget(pathService.resolve(guard.rootRealPath, result.from));
      yield* fingerprints.record(pathService.resolve(guard.rootRealPath, result.to));
      return `Moved '${result.from}' to '${result.to}'.`;
    }),
  ),
  delete_file: mw.text(
    "delete_file",
    Effect.fn("McpTools.delete_file")(function* (params: typeof DeleteFileParams.Type) {
      yield* maybeAutoCheckpoint(checkpoints, `delete_file ${params.path}`);
      const deleted = yield* guard
        .removePath(params.path, { recursive: params.recursive ?? false })
        .pipe(Effect.mapError(mapError("delete_file")));
      yield* fingerprints.forget(pathService.resolve(guard.rootRealPath, deleted));
      return `Deleted '${deleted}'.`;
    }),
  ),
});

const executeFreshWrite = <P extends Record<string, unknown> & { readonly path: string }>(input: {
  readonly toolName: string;
  readonly agentTool: ExecutableAgentTool<P>;
  readonly fs: FileSystem.FileSystem;
  readonly guard: WorkspaceGuard["Service"];
  readonly fingerprints: FileFingerprints["Service"];
  readonly lsp: Option.Option<LspManagerService>;
  readonly mapError: MutationDeps["mapError"];
  readonly params: P;
  readonly allowMissingLeaf: boolean;
}) =>
  Effect.gen(function* () {
    const {
      toolName,
      agentTool,
      fs,
      guard,
      fingerprints,
      lsp,
      mapError,
      params,
      allowMissingLeaf,
    } = input;
    const safePath = yield* guard
      .resolveContainedPath(params.path, { allowMissingLeaf, intent: "write" })
      .pipe(Effect.mapError(mapError(toolName)));
    yield* fingerprints
      .assertFresh(safePath, params.path, { allowMissing: allowMissingLeaf })
      .pipe(Effect.mapError(mapError(toolName)));
    const pre = yield* capturePreEditSnapshot(fs, lsp, [safePath]);
    const result = yield* executeAgentTool({ toolName, agentTool, guard, params });
    yield* fingerprints.record(safePath);
    return yield* appendPostEditDiagnostics({
      fs,
      lsp,
      safePaths: [safePath],
      prevMap: pre.prevMap,
      preOxlint: pre.preOxlint,
      baseText: result,
    });
  });

const makeMultiEditHandler = (deps: MutationDeps) =>
  deps.middleware.text(
    "multi_edit",
    Effect.fn("McpTools.multi_edit")(function* (params: typeof MultiEditParams.Type) {
      yield* maybeAutoCheckpoint(deps.checkpoints, `multi_edit (${params.files.length} file(s))`);
      const resolved = yield* Effect.forEach(
        params.files,
        (entry) => deps.guard.resolveContainedPath(entry.path).pipe(Effect.option),
        { concurrency: 4 },
      );
      const safePaths = Arr.dedupe(Arr.getSomes(resolved));
      const pre = yield* capturePreEditSnapshot(deps.fs, deps.lsp, safePaths);
      const output = yield* applyAtomicMultiEdit({
        fs: deps.fs,
        pathService: deps.pathService,
        guard: deps.guard,
        files: params.files,
        fingerprints: deps.fingerprints,
      }).pipe(Effect.mapError(deps.mapError("multi_edit")));
      return yield* appendPostEditDiagnostics({
        fs: deps.fs,
        lsp: deps.lsp,
        safePaths,
        prevMap: pre.prevMap,
        preOxlint: pre.preOxlint,
        baseText: output,
      });
    }),
  );

/** @stability unstable */
export const makeFileMutationHandlers = (deps: MutationDeps) => {
  const { fs, guard, middleware: mw, fingerprints, lsp, mapError } = deps;
  const writeTool = createWriteTool(guard.rootRealPath, { operations: guard.operations.write });
  const editTool = createEditTool(guard.rootRealPath, { operations: guard.operations.edit });

  return {
    write: mw.text(
      "write",
      Effect.fn("McpTools.write")(function* (params: typeof WriteParams.Type) {
        return yield* executeFreshWrite({
          toolName: "write",
          agentTool: writeTool,
          fs,
          guard,
          fingerprints,
          lsp,
          mapError,
          params,
          allowMissingLeaf: true,
        });
      }),
    ),
    edit: mw.text(
      "edit",
      Effect.fn("McpTools.edit")(function* (params: typeof EditParams.Type) {
        return yield* executeFreshWrite({
          toolName: "edit",
          agentTool: editTool,
          fs,
          guard,
          fingerprints,
          lsp,
          mapError,
          params,
          allowMissingLeaf: false,
        });
      }),
    ),
    multi_edit: makeMultiEditHandler(deps),
    ...makePathMutationHandlers(deps),
  };
};
