import { createRequire } from "node:module";

import {
  Array as Arr,
  Deferred,
  Duration,
  Effect,
  type FileSystem,
  Option,
  type Path,
  Record as Rec,
  Schema,
  type Scope,
  String as Str,
} from "effect";
import type { ChildProcessSpawner } from "effect/process";

import type { LspServerConfig, ResolvedHarnessConfig } from "../workspace/config";
import type { WorkspaceGuard } from "../workspace/confinement";
import { scrubbedHostEnv } from "../workspace/env-scrub";
import { initializeLspSession, type LspServerSession } from "./client-session";
import { spawnLspRpcClient } from "./jsonrpc-client";
import { runSingleFileOxlint } from "./oxlint";
import {
  diffDiagnostics,
  formatDiagnosticsSection,
  languageIdForExtension,
  type LspDiagnostic,
  LspError,
  toFileUri,
  uriToRelativePath,
} from "./protocol";

const TS_EXTENSIONS = new Set([".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs"]);

const PackageVersionSchema = Schema.fromJsonString(
  Schema.Struct({ version: Schema.optional(Schema.String) }),
);

export interface EditDiagnosticInput {
  readonly safePath: string;
  readonly previousText?: string | undefined;
  readonly currentText: string;
  readonly preOxlint?: ReadonlyArray<LspDiagnostic> | undefined;
}

export interface ServerSpec {
  readonly serverKey: string;
  readonly command: string;
  readonly args: ReadonlyArray<string>;
}

/** @stability unstable */
export interface LspDeps {
  readonly fs: FileSystem.FileSystem;
  readonly pathService: Path.Path;
  readonly spawner: ChildProcessSpawner.ChildProcessSpawner["Service"];
  readonly guard: WorkspaceGuard["Service"];
  readonly config: ResolvedHarnessConfig;
  readonly scope: Scope.Scope;
  readonly sessions: Map<string, Deferred.Deferred<LspServerSession, LspError>>;
}

/** @stability unstable */
export const resolveBuiltinTscSpec = Effect.fnUntraced(function* (
  fs: FileSystem.FileSystem,
  pathService: Path.Path,
  rootRealPath: string,
): Effect.fn.Return<Option.Option<ServerSpec>> {
  const localPkgPath = pathService.join(rootRealPath, "node_modules", "typescript", "package.json");
  const localTscBin = pathService.join(rootRealPath, "node_modules", ".bin", "tsc");
  const hasLocalPkg = yield* fs.exists(localPkgPath).pipe(Effect.orElseSucceed(() => false));
  const hasLocalBin = yield* fs.exists(localTscBin).pipe(Effect.orElseSucceed(() => false));

  if (hasLocalPkg && hasLocalBin) {
    const raw = yield* fs
      .readFileString(localPkgPath, "utf8")
      .pipe(Effect.flatMap(Schema.decodeEffect(PackageVersionSchema)), Effect.option);
    const major = Option.isSome(raw) ? raw.value.version : undefined;
    if (major !== undefined && Number(Str.split(".")(major)[0] ?? 0) >= 7) {
      return Option.some({
        serverKey: "typescript",
        command: localTscBin,
        args: ["--lsp", "--stdio"],
      });
    }
  }

  return yield* Effect.try({
    try: () => {
      const req = createRequire(import.meta.url);
      const pkgJson = req.resolve("typescript/package.json");
      const tscJs = pathService.join(pathService.dirname(pkgJson), "bin", "tsc");
      return {
        serverKey: "typescript",
        command: process.execPath,
        args: [tscJs, "--lsp", "--stdio"],
      } satisfies ServerSpec;
    },
    catch: () => LspError.make({ message: "typescript binary unavailable" }),
  }).pipe(Effect.option);
});

const matchConfiguredServer = (
  servers: Readonly<Record<string, LspServerConfig>>,
  ext: string,
): Option.Option<ServerSpec> => {
  const normalizedExt = Str.toLowerCase(ext);
  for (const [serverKey, cfg] of Rec.toEntries(servers)) {
    const exts = cfg.extensions ?? [];
    if (Arr.some(exts, (candidate) => Str.toLowerCase(candidate) === normalizedExt)) {
      return Option.some({ serverKey, command: cfg.command, args: cfg.args ?? [] });
    }
  }
  return Option.none();
};

/** @stability unstable */
export const resolveServerForPath = Effect.fnUntraced(function* (
  deps: LspDeps,
  safePath: string,
): Effect.fn.Return<Option.Option<ServerSpec>> {
  if (!deps.config.lspEnabled) {
    return Option.none();
  }
  const ext = Str.toLowerCase(deps.pathService.extname(safePath));
  const custom = matchConfiguredServer(deps.config.lspServers, ext);
  if (Option.isSome(custom)) {
    return custom;
  }
  return TS_EXTENSIONS.has(ext)
    ? yield* resolveBuiltinTscSpec(deps.fs, deps.pathService, deps.guard.rootRealPath)
    : Option.none();
});

/** @stability unstable */
export const getOrStartSession = Effect.fn("LspManager.session")(function* (
  deps: LspDeps,
  spec: ServerSpec,
  waitTimeoutMs: number,
): Effect.fn.Return<LspServerSession, LspError> {
  const existing = deps.sessions.get(spec.serverKey);
  if (existing !== undefined) {
    const waited = yield* Deferred.await(existing).pipe(
      Effect.timeoutOption(Duration.millis(waitTimeoutMs)),
    );
    return Option.isSome(waited)
      ? waited.value
      : yield* LspError.make({
          message: `LSP server '${spec.serverKey}' initialization timed out`,
        });
  }

  const deferred = yield* Deferred.make<LspServerSession, LspError>();
  deps.sessions.set(spec.serverKey, deferred);
  const env = { ...scrubbedHostEnv(deps.config.bashEnvAllowlist), NO_COLOR: "1" };

  const startEffect = initializeLspSession({
    serverKey: spec.serverKey,
    rootUri: toFileUri(deps.guard.rootRealPath),
    rootName: deps.pathService.basename(deps.guard.rootRealPath),
    spawnClient: (onNotification) =>
      spawnLspRpcClient({
        spawner: deps.spawner,
        parentScope: deps.scope,
        command: spec.command,
        args: spec.args,
        cwd: deps.guard.rootRealPath,
        env,
        onNotification,
      }),
  }).pipe(
    Effect.tapError(() => Effect.sync(() => deps.sessions.delete(spec.serverKey))),
    Deferred.into(deferred),
  );

  yield* startEffect.pipe(Effect.forkIn(deps.scope));
  const outcome = yield* Deferred.await(deferred).pipe(
    Effect.timeoutOption(Duration.millis(waitTimeoutMs)),
  );
  return Option.isSome(outcome)
    ? outcome.value
    : yield* LspError.make({
        message: `LSP server '${spec.serverKey}' startup exceeded ${waitTimeoutMs}ms`,
      });
});

const fetchLspPostEditPair = Effect.fnUntraced(function* (params: {
  readonly deps: LspDeps;
  readonly spec: ServerSpec;
  readonly uri: string;
  readonly languageId: string;
  readonly edit: EditDiagnosticInput;
  readonly timeoutMs: number;
}) {
  const { deps, spec, uri, languageId, edit, timeoutMs } = params;
  const sessionOpt = yield* getOrStartSession(deps, spec, timeoutMs).pipe(Effect.option);
  if (Option.isNone(sessionOpt)) {
    return {
      baseline: [] as ReadonlyArray<LspDiagnostic>,
      current: [] as ReadonlyArray<LspDiagnostic>,
    };
  }
  const session = sessionOpt.value;
  let baseline = session.getBaseline(uri);
  if (baseline === undefined) {
    if (edit.previousText === undefined) {
      baseline = [];
    } else {
      const preSeq = session.capturePublishSeq(uri);
      yield* session
        .syncDocument({ uri, languageId, text: edit.previousText, notifySave: false })
        .pipe(Effect.ignore);
      baseline = yield* session
        .fetchDiagnostics({ uri, timeoutMs, sinceSeq: preSeq })
        .pipe(Effect.orElseSucceed((): ReadonlyArray<LspDiagnostic> => []));
    }
  }
  const currentSeq = session.capturePublishSeq(uri);
  yield* session
    .syncDocument({ uri, languageId, text: edit.currentText, notifySave: true })
    .pipe(Effect.ignore);
  const current = yield* session
    .fetchDiagnostics({ uri, timeoutMs, sinceSeq: currentSeq })
    .pipe(Effect.orElseSucceed((): ReadonlyArray<LspDiagnostic> => []));
  session.setBaseline(uri, current);
  return { baseline, current };
});

/** @stability unstable */
export const processSingleEditDiagnostics = Effect.fnUntraced(function* (
  deps: LspDeps,
  edit: EditDiagnosticInput,
): Effect.fn.Return<Option.Option<string>> {
  const specOption = yield* resolveServerForPath(deps, edit.safePath);
  const uri = toFileUri(edit.safePath);
  const relPath = Option.getOrElse(
    uriToRelativePath({
      uri,
      pathService: deps.pathService,
      rootRealPath: deps.guard.rootRealPath,
    }),
    () => edit.safePath,
  );
  const lspPair = Option.isSome(specOption)
    ? yield* fetchLspPostEditPair({
        deps,
        spec: specOption.value,
        uri,
        languageId: languageIdForExtension(deps.pathService.extname(edit.safePath)),
        edit,
        timeoutMs: deps.config.lspPostEditTimeoutMs,
      })
    : { baseline: [], current: [] };

  const oxlintCurrent = deps.config.lspOxlint
    ? yield* runSingleFileOxlint({
        fs: deps.fs,
        pathService: deps.pathService,
        spawner: deps.spawner,
        rootRealPath: deps.guard.rootRealPath,
        safePath: edit.safePath,
        envAllowlist: deps.config.bashEnvAllowlist,
      })
    : [];

  const introduced = diffDiagnostics({
    baseline: [...lspPair.baseline, ...(edit.preOxlint ?? [])],
    current: [...lspPair.current, ...oxlintCurrent],
  });
  return introduced.length === 0
    ? Option.none()
    : Option.some(formatDiagnosticsSection({ relPath, diagnostics: Arr.take(introduced, 20) }));
});
