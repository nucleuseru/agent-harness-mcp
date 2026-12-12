import { Array as Arr, Deferred, Duration, Effect, Option, Predicate, Ref } from "effect";

import type { LspRpcClient } from "./jsonrpc-client";
import {
  decodeDiagnosticReport,
  decodePublishDiagnostics,
  type LspDiagnostic,
  type LspError,
} from "./protocol";

interface OpenDocState {
  readonly version: number;
  readonly text: string;
}

export interface LspServerSession {
  readonly serverKey: string;
  readonly rpc: LspRpcClient;
  readonly supportsPullDiagnostics: boolean;
  readonly capturePublishSeq: (uri: string) => number;
  readonly syncDocument: (params: {
    readonly uri: string;
    readonly languageId: string;
    readonly text: string;
    readonly notifySave: boolean;
  }) => Effect.Effect<boolean, LspError>;
  readonly fetchDiagnostics: (params: {
    readonly uri: string;
    readonly timeoutMs: number;
    readonly sinceSeq?: number | undefined;
  }) => Effect.Effect<ReadonlyArray<LspDiagnostic>, LspError>;
  readonly getBaseline: (uri: string) => ReadonlyArray<LspDiagnostic> | undefined;
  readonly setBaseline: (uri: string, diags: ReadonlyArray<LspDiagnostic>) => void;
  readonly close: Effect.Effect<void>;
}

const CLIENT_CAPABILITIES = {
  textDocument: {
    publishDiagnostics: { relatedInformation: true },
    diagnostic: { dynamicRegistration: false },
    documentSymbol: { hierarchicalDocumentSymbolSupport: true },
    definition: { linkSupport: true },
    references: {},
  },
  workspace: { symbol: {} },
};

const hasDiagnosticProvider = (initResult: unknown): boolean =>
  Predicate.isObject(initResult) &&
  Predicate.isObject(initResult["capabilities"]) &&
  Predicate.isObject(initResult["capabilities"]["diagnosticProvider"]);

const createNotificationHandler = (deps: {
  readonly published: Map<string, ReadonlyArray<LspDiagnostic>>;
  readonly publishSeq: Map<string, number>;
  readonly waiters: Map<string, Array<Deferred.Deferred<ReadonlyArray<LspDiagnostic>>>>;
}) =>
  Effect.fnUntraced(function* (method: string, params: unknown) {
    if (method !== "textDocument/publishDiagnostics") {
      return;
    }
    const decoded = decodePublishDiagnostics(params);
    if (Option.isNone(decoded)) {
      return;
    }
    const { uri, diagnostics } = decoded.value;
    deps.published.set(uri, diagnostics);
    deps.publishSeq.set(uri, (deps.publishSeq.get(uri) ?? 0) + 1);
    const pending = deps.waiters.get(uri);
    if (pending === undefined || pending.length === 0) {
      return;
    }
    deps.waiters.delete(uri);
    for (const waiter of pending) {
      yield* Deferred.succeed(waiter, diagnostics).pipe(Effect.ignore);
    }
  });

const waitForPublishedDiagnostics = Effect.fnUntraced(function* (params: {
  readonly uri: string;
  readonly timeoutMs: number;
  readonly sinceSeq?: number | undefined;
  readonly published: Map<string, ReadonlyArray<LspDiagnostic>>;
  readonly publishSeq: Map<string, number>;
  readonly waiters: Map<string, Array<Deferred.Deferred<ReadonlyArray<LspDiagnostic>>>>;
}) {
  if (params.sinceSeq !== undefined && (params.publishSeq.get(params.uri) ?? 0) > params.sinceSeq) {
    return params.published.get(params.uri) ?? [];
  }
  const waiter = yield* Deferred.make<ReadonlyArray<LspDiagnostic>>();
  const existing = params.waiters.get(params.uri) ?? [];
  existing.push(waiter);
  params.waiters.set(params.uri, existing);
  const res = yield* Deferred.await(waiter).pipe(
    Effect.timeoutOption(Duration.millis(Math.max(50, params.timeoutMs))),
  );
  if (Option.isSome(res)) {
    return res.value;
  }
  const currentWaiters = params.waiters.get(params.uri);
  if (currentWaiters !== undefined) {
    const remaining = Arr.filter(currentWaiters, (entry) => entry !== waiter);
    if (remaining.length === 0) {
      params.waiters.delete(params.uri);
    } else {
      params.waiters.set(params.uri, remaining);
    }
  }
  return params.published.get(params.uri) ?? [];
});

const makeSyncDocument = (
  rpc: LspRpcClient,
  openDocsRef: Ref.Ref<Map<string, OpenDocState>>,
): LspServerSession["syncDocument"] =>
  Effect.fnUntraced(function* (input) {
    const docs = yield* Ref.get(openDocsRef);
    const current = docs.get(input.uri);
    let sent = false;
    if (current === undefined) {
      yield* rpc.notify("textDocument/didOpen", {
        textDocument: {
          uri: input.uri,
          languageId: input.languageId,
          version: 1,
          text: input.text,
        },
      });
      yield* Ref.update(openDocsRef, (map) =>
        new Map(map).set(input.uri, { version: 1, text: input.text }),
      );
      sent = true;
    } else if (current.text !== input.text) {
      const nextVersion = current.version + 1;
      yield* rpc.notify("textDocument/didChange", {
        textDocument: { uri: input.uri, version: nextVersion },
        contentChanges: [{ text: input.text }],
      });
      yield* Ref.update(openDocsRef, (map) =>
        new Map(map).set(input.uri, { version: nextVersion, text: input.text }),
      );
      sent = true;
    }
    if (input.notifySave) {
      yield* rpc.notify("textDocument/didSave", {
        textDocument: { uri: input.uri },
        text: input.text,
      });
      sent = true;
    }
    return sent;
  });

const makeFetchDiagnostics = (deps: {
  readonly rpc: LspRpcClient;
  readonly supportsPullDiagnostics: boolean;
  readonly published: Map<string, ReadonlyArray<LspDiagnostic>>;
  readonly publishSeq: Map<string, number>;
  readonly waiters: Map<string, Array<Deferred.Deferred<ReadonlyArray<LspDiagnostic>>>>;
}): LspServerSession["fetchDiagnostics"] =>
  Effect.fnUntraced(function* (input) {
    if (!deps.supportsPullDiagnostics) {
      return yield* waitForPublishedDiagnostics({
        uri: input.uri,
        timeoutMs: input.timeoutMs,
        sinceSeq: input.sinceSeq,
        published: deps.published,
        publishSeq: deps.publishSeq,
        waiters: deps.waiters,
      });
    }
    const raw = yield* deps.rpc.request(
      "textDocument/diagnostic",
      { textDocument: { uri: input.uri } },
      input.timeoutMs,
    );
    const decoded = decodeDiagnosticReport(raw);
    if (Option.isSome(decoded) && decoded.value.kind === "full") {
      const items = decoded.value.items ?? [];
      deps.published.set(input.uri, items);
      return items;
    }
    return deps.published.get(input.uri) ?? [];
  });

/**
 * Performs the LSP `initialize` / `initialized` handshake and returns a live document-tracking session.
 *
 * @stability unstable
 */
export const initializeLspSession = Effect.fn("LspSession.initialize")(function* (params: {
  readonly serverKey: string;
  readonly rootUri: string;
  readonly rootName: string;
  readonly spawnClient: (
    onNotification: (method: string, payload: unknown) => Effect.Effect<void>,
  ) => Effect.Effect<LspRpcClient, LspError>;
}): Effect.fn.Return<LspServerSession, LspError> {
  const published = new Map<string, ReadonlyArray<LspDiagnostic>>();
  const publishSeq = new Map<string, number>();
  const waiters = new Map<string, Array<Deferred.Deferred<ReadonlyArray<LspDiagnostic>>>>();
  const baselines = new Map<string, ReadonlyArray<LspDiagnostic>>();
  const openDocsRef = yield* Ref.make(new Map<string, OpenDocState>());

  const rpc = yield* params.spawnClient(
    createNotificationHandler({ published, publishSeq, waiters }),
  );
  const initResult = yield* rpc
    .request("initialize", {
      processId: process.pid,
      rootUri: params.rootUri,
      capabilities: CLIENT_CAPABILITIES,
      workspaceFolders: [{ uri: params.rootUri, name: params.rootName }],
    })
    .pipe(Effect.tapError(() => rpc.shutdown));

  yield* rpc.notify("initialized", {}).pipe(Effect.tapError(() => rpc.shutdown));
  const supportsPullDiagnostics = hasDiagnosticProvider(initResult);

  return {
    serverKey: params.serverKey,
    rpc,
    supportsPullDiagnostics,
    capturePublishSeq: (uri) => publishSeq.get(uri) ?? 0,
    syncDocument: makeSyncDocument(rpc, openDocsRef),
    fetchDiagnostics: makeFetchDiagnostics({
      rpc,
      supportsPullDiagnostics,
      published,
      publishSeq,
      waiters,
    }),
    getBaseline: (uri) => baselines.get(uri),
    setBaseline: (uri, diags) => {
      baselines.set(uri, diags);
    },
    close: rpc.shutdown,
  };
});
