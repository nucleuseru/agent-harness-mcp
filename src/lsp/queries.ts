import {
  Array as Arr,
  Effect,
  type FileSystem,
  Option,
  type Path,
  Result,
  String as Str,
} from "effect";
import type { ChildProcessSpawner } from "effect/process";

import type { ResolvedHarnessConfig } from "../workspace/config";
import type { WorkspaceGuard } from "../workspace/confinement";
import type { LspServerSession } from "./client-session";
import { runSingleFileOxlint } from "./oxlint";
import {
  decodeDocumentSymbols,
  decodeLocations,
  decodeWorkspaceSymbols,
  formatDiagnosticsSection,
  formatSymbolKind,
  languageIdForExtension,
  type LspDocumentSymbol,
  LspError,
  type LspRange,
  type LspSymbolInformation,
  toFileUri,
  uriToRelativePath,
} from "./protocol";

const REQUEST_TIMEOUT_MS = 5_000;
const MAX_RESULTS = 60;

/** @stability unstable */
export interface QueryDeps {
  readonly fs: FileSystem.FileSystem;
  readonly pathService: Path.Path;
  readonly spawner: ChildProcessSpawner.ChildProcessSpawner["Service"];
  readonly guard: WorkspaceGuard["Service"];
  readonly config: ResolvedHarnessConfig;
  readonly requireSessionForFile: (safePath: string) => Effect.Effect<LspServerSession, LspError>;
  readonly requireTypescriptSession: Effect.Effect<LspServerSession, LspError>;
}

const syncFromDisk = Effect.fnUntraced(function* (
  deps: QueryDeps,
  session: LspServerSession,
  safePath: string,
): Effect.fn.Return<
  {
    readonly uri: string;
    readonly relPath: string;
    readonly publishSeq: number;
    readonly synced: boolean;
  },
  LspError
> {
  const text = yield* deps.fs
    .readFileString(safePath, "utf8")
    .pipe(Effect.mapError((error) => LspError.make({ message: String(error) })));
  const uri = toFileUri(safePath);
  const languageId = languageIdForExtension(deps.pathService.extname(safePath));
  const publishSeq = session.capturePublishSeq(uri);
  const synced = yield* session.syncDocument({ uri, languageId, text, notifySave: false });
  const relPath = Option.getOrElse(
    uriToRelativePath({
      uri,
      pathService: deps.pathService,
      rootRealPath: deps.guard.rootRealPath,
    }),
    () => safePath,
  );
  return { uri, relPath, publishSeq, synced };
});

const formatRange = (range: LspRange): string =>
  `L${range.start.line + 1}:${range.start.character + 1}-L${range.end.line + 1}:${range.end.character + 1}`;

const flattenDocSymbols = (
  items: ReadonlyArray<LspDocumentSymbol>,
  indent = 0,
): ReadonlyArray<string> => {
  const lines: Array<string> = [];
  const prefix = Str.repeat(indent)("  ");
  for (const sym of items) {
    lines.push(`${prefix}${formatSymbolKind(sym.kind)} ${sym.name} (${formatRange(sym.range)})`);
    if (sym.children !== undefined && sym.children.length > 0) {
      lines.push(...flattenDocSymbols(sym.children, indent + 1));
    }
  }
  return lines;
};

const formatLocations = (deps: QueryDeps, raw: unknown, emptyMessage: string): string => {
  const items = decodeLocations(raw);
  if (items.length === 0) {
    return emptyMessage;
  }
  const lines = Arr.filterMap(items, (entry) => {
    const rel = uriToRelativePath({
      uri: entry.uri,
      pathService: deps.pathService,
      rootRealPath: deps.guard.rootRealPath,
    });
    return Option.isSome(rel)
      ? Result.succeed(
          `${rel.value}:${entry.range.start.line + 1}:${entry.range.start.character + 1}`,
        )
      : Result.failVoid;
  });
  return lines.length === 0 ? emptyMessage : Arr.join(Arr.take(lines, MAX_RESULTS), "\n");
};

/** @stability unstable */
export const makeOutlineQuery = (deps: QueryDeps) =>
  Effect.fn("LspManager.outline")(function* (safePath: string): Effect.fn.Return<string, LspError> {
    const session = yield* deps.requireSessionForFile(safePath);
    const { uri } = yield* syncFromDisk(deps, session, safePath);
    const raw = yield* session.rpc.request(
      "textDocument/documentSymbol",
      { textDocument: { uri } },
      REQUEST_TIMEOUT_MS,
    );
    const decoded = decodeDocumentSymbols(raw);
    if (Option.isNone(decoded) || decoded.value.length === 0) {
      return "(no symbols found)";
    }
    const first = decoded.value[0];
    if (first !== undefined && "selectionRange" in first) {
      return Arr.join(flattenDocSymbols(decoded.value as ReadonlyArray<LspDocumentSymbol>), "\n");
    }
    const flat = decoded.value as ReadonlyArray<LspSymbolInformation>;
    return Arr.join(
      Arr.map(flat, (sym) => `${formatSymbolKind(sym.kind)} ${sym.name}`),
      "\n",
    );
  });

/** @stability unstable */
export const makePositionQuery = (params: {
  readonly deps: QueryDeps;
  readonly method: "textDocument/definition" | "textDocument/references";
}) =>
  Effect.fn(`LspManager.${params.method}`)(function* (query: {
    readonly safePath: string;
    readonly line: number;
    readonly character: number;
    readonly includeDeclaration?: boolean | undefined;
  }): Effect.fn.Return<string, LspError> {
    const session = yield* params.deps.requireSessionForFile(query.safePath);
    const { uri } = yield* syncFromDisk(params.deps, session, query.safePath);
    const lspParams = {
      textDocument: { uri },
      position: {
        line: Math.max(0, query.line - 1),
        character: Math.max(0, query.character - 1),
      },
      ...(params.method === "textDocument/references"
        ? { context: { includeDeclaration: query.includeDeclaration ?? true } }
        : {}),
    };
    const raw = yield* session.rpc.request(params.method, lspParams, REQUEST_TIMEOUT_MS);
    const empty =
      params.method === "textDocument/definition"
        ? "(no definition found)"
        : "(no references found)";
    return formatLocations(params.deps, raw, empty);
  });

/** @stability unstable */
export const makeDiagnosticsQuery = (deps: QueryDeps) =>
  Effect.fn("LspManager.diagnostics")(function* (
    safePath: string,
  ): Effect.fn.Return<string, LspError> {
    const session = yield* deps.requireSessionForFile(safePath);
    const { uri, relPath, publishSeq, synced } = yield* syncFromDisk(deps, session, safePath);
    const lspDiags = yield* session.fetchDiagnostics({
      uri,
      timeoutMs: REQUEST_TIMEOUT_MS,
      ...(synced ? { sinceSeq: publishSeq } : {}),
    });
    const oxlintDiags = deps.config.lspOxlint
      ? yield* runSingleFileOxlint({
          fs: deps.fs,
          pathService: deps.pathService,
          spawner: deps.spawner,
          rootRealPath: deps.guard.rootRealPath,
          safePath,
          envAllowlist: deps.config.bashEnvAllowlist,
        })
      : [];
    const all = [...lspDiags, ...oxlintDiags];
    session.setBaseline(uri, lspDiags);
    return all.length === 0
      ? "(no diagnostics)"
      : formatDiagnosticsSection({ relPath, diagnostics: all });
  });

/** @stability unstable */
export const makeWorkspaceSymbolsQuery = (deps: QueryDeps) =>
  Effect.fn("LspManager.workspaceSymbols")(function* (
    query: string,
  ): Effect.fn.Return<string, LspError> {
    const session = yield* deps.requireTypescriptSession;
    const raw = yield* session.rpc.request("workspace/symbol", { query }, REQUEST_TIMEOUT_MS);
    const decoded = decodeWorkspaceSymbols(raw);
    if (Option.isNone(decoded) || decoded.value.length === 0) {
      return "(no matching symbols)";
    }
    const lines = Arr.filterMap(decoded.value, (sym) => {
      const rel = uriToRelativePath({
        uri: sym.location.uri,
        pathService: deps.pathService,
        rootRealPath: deps.guard.rootRealPath,
      });
      if (Option.isNone(rel)) {
        return Result.failVoid;
      }
      const lineSuffix =
        sym.location.range === undefined ? "" : `:${sym.location.range.start.line + 1}`;
      return Result.succeed(
        `${formatSymbolKind(sym.kind)} ${sym.name} — ${rel.value}${lineSuffix}`,
      );
    });
    return lines.length === 0
      ? "(no matching workspace symbols)"
      : Arr.join(Arr.take(lines, MAX_RESULTS), "\n");
  });
