import {
  Array as Arr,
  Context,
  Deferred,
  Effect,
  FileSystem,
  Layer,
  Option,
  Path,
  String as Str,
} from "effect";
import { ChildProcessSpawner } from "effect/process";

import { DEFAULT_RESOLVED_CONFIG, WorkspaceConfig } from "../workspace/config";
import { WorkspaceGuard } from "../workspace/confinement";
import type { LspServerSession } from "./client-session";
import { runSingleFileOxlint } from "./oxlint";
import { type LspDiagnostic, LspError } from "./protocol";
import {
  makeDiagnosticsQuery,
  makeOutlineQuery,
  makePositionQuery,
  makeWorkspaceSymbolsQuery,
  type QueryDeps,
} from "./queries";
import {
  type EditDiagnosticInput,
  getOrStartSession,
  type LspDeps,
  processSingleEditDiagnostics,
  resolveBuiltinTscSpec,
  resolveServerForPath,
} from "./server-resolver";

export { type EditDiagnosticInput, LspError };
export type { LspDiagnostic };

const COLD_INIT_TIMEOUT_MS = 12_000;

export interface LspManagerService {
  readonly capturePreEditOxlint: (
    safePaths: ReadonlyArray<string>,
  ) => Effect.Effect<ReadonlyMap<string, ReadonlyArray<LspDiagnostic>>>;
  readonly afterEdit: (
    edits: ReadonlyArray<EditDiagnosticInput>,
  ) => Effect.Effect<Option.Option<string>>;
  readonly outline: (safePath: string) => Effect.Effect<string, LspError>;
  readonly tryOutlineLines: (
    safePath: string,
  ) => Effect.Effect<Option.Option<ReadonlyArray<string>>>;
  readonly definition: (params: {
    readonly safePath: string;
    readonly line: number;
    readonly character: number;
  }) => Effect.Effect<string, LspError>;
  readonly references: (params: {
    readonly safePath: string;
    readonly line: number;
    readonly character: number;
    readonly includeDeclaration?: boolean | undefined;
  }) => Effect.Effect<string, LspError>;
  readonly diagnostics: (safePath: string) => Effect.Effect<string, LspError>;
  readonly workspaceSymbols: (query: string) => Effect.Effect<string, LspError>;
}

const registerCloseFinalizer = (
  sessions: Map<string, Deferred.Deferred<LspServerSession, LspError>>,
) =>
  Effect.addFinalizer(() =>
    Effect.gen(function* () {
      const deferreds = [...sessions.values()];
      sessions.clear();
      for (const def of deferreds) {
        if (yield* Deferred.isDone(def)) {
          const sessionOpt = yield* Deferred.await(def).pipe(Effect.option);
          if (Option.isSome(sessionOpt)) {
            yield* sessionOpt.value.close;
          }
        }
      }
    }),
  );

const buildQueryDeps = (deps: LspDeps): QueryDeps => ({
  fs: deps.fs,
  pathService: deps.pathService,
  spawner: deps.spawner,
  guard: deps.guard,
  config: deps.config,
  requireSessionForFile: Effect.fnUntraced(function* (safePath: string) {
    const specOption = yield* resolveServerForPath(deps, safePath);
    if (Option.isNone(specOption)) {
      return yield* LspError.make({
        message: `No LSP server configured or available for '${deps.pathService.basename(safePath)}'`,
      });
    }
    return yield* getOrStartSession(deps, specOption.value, COLD_INIT_TIMEOUT_MS);
  }),
  requireTypescriptSession: Effect.gen(function* () {
    const tsSpec = yield* resolveBuiltinTscSpec(deps.fs, deps.pathService, deps.guard.rootRealPath);
    if (!deps.config.lspEnabled || Option.isNone(tsSpec)) {
      return yield* LspError.make({ message: "TypeScript LSP server is disabled or unavailable" });
    }
    return yield* getOrStartSession(deps, tsSpec.value, COLD_INIT_TIMEOUT_MS);
  }),
});

const makeCapturePreEditOxlint =
  (deps: LspDeps): LspManagerService["capturePreEditOxlint"] =>
  (safePaths) =>
    !deps.config.lspEnabled || !deps.config.lspOxlint
      ? Effect.succeed(new Map())
      : Effect.forEach(
          safePaths,
          (safePath) =>
            runSingleFileOxlint({
              fs: deps.fs,
              pathService: deps.pathService,
              spawner: deps.spawner,
              rootRealPath: deps.guard.rootRealPath,
              safePath,
              envAllowlist: deps.config.bashEnvAllowlist,
            }).pipe(Effect.map((diags) => [safePath, diags] as const)),
          { concurrency: 4 },
        ).pipe(Effect.map((entries) => new Map(entries)));

const makeAfterEdit =
  (deps: LspDeps): LspManagerService["afterEdit"] =>
  (edits) =>
    !deps.config.lspEnabled || edits.length === 0
      ? Effect.succeedNone
      : Effect.forEach(edits, (edit) => processSingleEditDiagnostics(deps, edit), {
          concurrency: 1,
        }).pipe(
          Effect.map((sections) => {
            const found = Arr.getSomes(sections);
            return found.length === 0
              ? Option.none()
              : Option.some(`[New diagnostics]\n${Arr.join(found, "\n")}`);
          }),
        );

const makeLspManagerService = Effect.fn("LspManager.make")(function* () {
  const maybeConfig = yield* Effect.serviceOption(WorkspaceConfig);
  const deps: LspDeps = {
    fs: yield* FileSystem.FileSystem,
    pathService: yield* Path.Path,
    spawner: yield* ChildProcessSpawner.ChildProcessSpawner,
    guard: yield* WorkspaceGuard,
    config: Option.getOrElse(maybeConfig, () => DEFAULT_RESOLVED_CONFIG),
    scope: yield* Effect.scope,
    sessions: new Map(),
  };
  yield* registerCloseFinalizer(deps.sessions);
  const queryDeps = buildQueryDeps(deps);
  const outlineFn = makeOutlineQuery(queryDeps);

  return LspManager.of({
    capturePreEditOxlint: makeCapturePreEditOxlint(deps),
    afterEdit: makeAfterEdit(deps),
    outline: outlineFn,
    tryOutlineLines: (safePath) =>
      outlineFn(safePath).pipe(
        Effect.map((text) =>
          text === "(no symbols found)" ? Option.some([]) : Option.some(Str.split("\n")(text)),
        ),
        Effect.orElseSucceed(() => Option.none<ReadonlyArray<string>>()),
      ),
    definition: makePositionQuery({ deps: queryDeps, method: "textDocument/definition" }),
    references: makePositionQuery({ deps: queryDeps, method: "textDocument/references" }),
    diagnostics: makeDiagnosticsQuery(queryDeps),
    workspaceSymbols: makeWorkspaceSymbolsQuery(queryDeps),
  });
});

/**
 * Lazily manages TypeScript 7 (`tsc --lsp --stdio`) and configured LSP servers for
 * non-blocking post-edit diagnostics and `code_intel` navigation.
 *
 * @stability unstable
 */
export class LspManager extends Context.Service<LspManager, LspManagerService>()(
  "web-agent-harness/lsp/manager/LspManager",
) {
  /** @stability unstable */
  static readonly layer: Layer.Layer<
    LspManager,
    never,
    FileSystem.FileSystem | Path.Path | ChildProcessSpawner.ChildProcessSpawner | WorkspaceGuard
  > = Layer.effect(LspManager, makeLspManagerService());
}
