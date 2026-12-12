import {
  Array as Arr,
  type Cause,
  Deferred,
  Duration,
  Effect,
  Exit,
  Option,
  Predicate,
  Queue,
  Schema,
  Scope,
  Stream,
} from "effect";
import { ChildProcess, type ChildProcessSpawner } from "effect/process";

import { formatUnknownError } from "../shared/errors";
import { LspError } from "./protocol";

const DEFAULT_REQUEST_TIMEOUT_MS = 10_000;
const SHUTDOWN_TIMEOUT = Duration.millis(800);
const utf8Encoder = new TextEncoder();
const utf8Decoder = new TextDecoder();
const HEADER_SEPARATOR = utf8Encoder.encode("\r\n\r\n");
const UnknownFromJsonString = Schema.fromJsonString(Schema.Unknown);

export interface LspRpcClient {
  readonly request: <A = unknown>(
    method: string,
    params?: unknown,
    timeoutMs?: number,
  ) => Effect.Effect<A, LspError>;
  readonly notify: (method: string, params?: unknown) => Effect.Effect<void, LspError>;
  readonly shutdown: Effect.Effect<void>;
}

interface PendingEntry {
  readonly deferred: Deferred.Deferred<unknown, LspError>;
}

const findSubarrayIndex = (haystack: Uint8Array, needle: Uint8Array): number => {
  const limit = haystack.byteLength - needle.byteLength;
  for (let i = 0; i <= limit; i += 1) {
    let matched = true;
    for (let j = 0; j < needle.byteLength; j += 1) {
      if (haystack[i + j] !== needle[j]) {
        matched = false;
        break;
      }
    }
    if (matched) {
      return i;
    }
  }
  return -1;
};

const concatBytes = (a: Uint8Array, b: Uint8Array): Uint8Array => {
  if (a.byteLength === 0) {
    return b;
  }
  const out = new Uint8Array(a.byteLength + b.byteLength);
  out.set(a, 0);
  out.set(b, a.byteLength);
  return out;
};

const parseContentLength = (headerText: string): number | undefined => {
  const match = /content-length:\s*(\d+)/iu.exec(headerText);
  if (match?.[1] === undefined) {
    return undefined;
  }
  const parsed = Number(match[1]);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : undefined;
};

const encodeFrame = (payload: unknown): Effect.Effect<Uint8Array, LspError> =>
  Schema.encodeEffect(UnknownFromJsonString)(payload).pipe(
    Effect.mapBoth({
      onSuccess: (json) => {
        const body = utf8Encoder.encode(json);
        const header = utf8Encoder.encode(`Content-Length: ${body.byteLength}\r\n\r\n`);
        return concatBytes(header, body);
      },
      onFailure: (error) => LspError.make({ message: formatUnknownError(error) }),
    }),
  );

const failAllPending = (pending: Map<number, PendingEntry>, message: string): Effect.Effect<void> =>
  Effect.gen(function* () {
    const entries = [...pending.values()];
    pending.clear();
    for (const entry of entries) {
      yield* Deferred.fail(entry.deferred, LspError.make({ message })).pipe(Effect.ignore);
    }
  });

const dispatchJsonMessage = (deps: {
  readonly rawText: string;
  readonly pending: Map<number, PendingEntry>;
  readonly sendRaw: (payload: unknown) => Effect.Effect<void>;
  readonly onNotification: (method: string, params: unknown) => Effect.Effect<void>;
}): Effect.Effect<void> =>
  Schema.decodeEffect(UnknownFromJsonString)(deps.rawText).pipe(
    Effect.flatMap((msg) => {
      if (!Predicate.isObject(msg)) {
        return Effect.void;
      }
      const id = msg["id"];
      const method = msg["method"];
      if (Predicate.isString(method) && id !== undefined) {
        const result = method === "workspace/configuration" ? [] : null;
        return deps.sendRaw({ jsonrpc: "2.0", id, result });
      }
      if (Predicate.isNumber(id) && !Predicate.isString(method)) {
        const entry = deps.pending.get(id);
        if (entry === undefined) {
          return Effect.void;
        }
        deps.pending.delete(id);
        const err = msg["error"];
        if (Predicate.isObject(err)) {
          const message = Predicate.isString(err["message"])
            ? err["message"]
            : "LSP request failed";
          return Deferred.fail(entry.deferred, LspError.make({ message })).pipe(Effect.asVoid);
        }
        return Deferred.succeed(entry.deferred, msg["result"]).pipe(Effect.asVoid);
      }
      if (Predicate.isString(method)) {
        return deps.onNotification(method, msg["params"]);
      }
      return Effect.void;
    }),
    Effect.ignore,
  );

const pumpStdoutFrames = (deps: {
  readonly stdout: Stream.Stream<Uint8Array, unknown>;
  readonly pending: Map<number, PendingEntry>;
  readonly sendRaw: (payload: unknown) => Effect.Effect<void>;
  readonly onNotification: (method: string, params: unknown) => Effect.Effect<void>;
}): Effect.Effect<void> =>
  Effect.gen(function* () {
    let buffer: Uint8Array = new Uint8Array(0);
    yield* deps.stdout.pipe(
      Stream.runForEach((chunk) =>
        Effect.gen(function* () {
          buffer = concatBytes(buffer, chunk);
          while (true) {
            const sepIdx = findSubarrayIndex(buffer, HEADER_SEPARATOR);
            if (sepIdx === -1) {
              break;
            }
            const headerText = utf8Decoder.decode(buffer.subarray(0, sepIdx));
            const length = parseContentLength(headerText);
            if (length === undefined) {
              buffer = buffer.subarray(sepIdx + HEADER_SEPARATOR.byteLength);
              continue;
            }
            const frameStart = sepIdx + HEADER_SEPARATOR.byteLength;
            if (buffer.byteLength < frameStart + length) {
              break;
            }
            const rawText = utf8Decoder.decode(buffer.subarray(frameStart, frameStart + length));
            buffer = buffer.subarray(frameStart + length);
            yield* dispatchJsonMessage({
              rawText,
              pending: deps.pending,
              sendRaw: deps.sendRaw,
              onNotification: deps.onNotification,
            });
          }
        }),
      ),
      Effect.ignore,
    );
    yield* failAllPending(deps.pending, "LSP server stdout stream closed");
  });

const buildClientApi = (deps: {
  readonly childScope: Scope.Closeable;
  readonly stdinQueue: Queue.Queue<Uint8Array, Cause.Done>;
  readonly pending: Map<number, PendingEntry>;
  readonly sendRaw: (payload: unknown) => Effect.Effect<void, LspError>;
}): LspRpcClient => {
  let nextId = 1;
  const request = <A = unknown>(
    method: string,
    params?: unknown,
    timeoutMs = DEFAULT_REQUEST_TIMEOUT_MS,
  ): Effect.Effect<A, LspError> =>
    Effect.gen(function* () {
      const id = nextId;
      nextId += 1;
      const deferred = yield* Deferred.make<unknown, LspError>();
      deps.pending.set(id, { deferred });
      const payload =
        params === undefined
          ? { jsonrpc: "2.0", id, method }
          : { jsonrpc: "2.0", id, method, params };
      yield* deps
        .sendRaw(payload)
        .pipe(Effect.tapError(() => Effect.sync(() => deps.pending.delete(id))));
      const outcome = yield* Deferred.await(deferred).pipe(
        Effect.timeoutOption(Duration.millis(Math.max(50, timeoutMs))),
      );
      if (Option.isNone(outcome)) {
        deps.pending.delete(id);
        return yield* LspError.make({ message: `LSP request '${method}' timed out` });
      }
      return outcome.value as A;
    });

  const notify = (method: string, params?: unknown): Effect.Effect<void, LspError> =>
    deps.sendRaw(
      params === undefined ? { jsonrpc: "2.0", method } : { jsonrpc: "2.0", method, params },
    );

  const shutdown = Effect.gen(function* () {
    yield* request("shutdown", undefined, Duration.toMillis(SHUTDOWN_TIMEOUT)).pipe(Effect.ignore);
    yield* notify("exit").pipe(Effect.ignore);
    yield* Queue.end(deps.stdinQueue).pipe(Effect.ignore);
    yield* failAllPending(deps.pending, "LSP client shut down");
    yield* Scope.close(deps.childScope, Exit.void).pipe(Effect.ignore);
  });

  return { request, notify, shutdown };
};

const makeSendRaw =
  (stdinQueue: Queue.Queue<Uint8Array, Cause.Done>) =>
  (payload: unknown): Effect.Effect<void, LspError> =>
    encodeFrame(payload).pipe(
      Effect.flatMap((bytes) =>
        Queue.offer(stdinQueue, bytes).pipe(
          Effect.mapError((error) => LspError.make({ message: formatUnknownError(error) })),
        ),
      ),
      Effect.asVoid,
    );

/**
 * Spawns a `Content-Length`-framed JSON-RPC 2.0 LSP server process inside the provided scope.
 *
 * @stability unstable
 */
export const spawnLspRpcClient = Effect.fn("LspRpcClient.spawn")(function* (params: {
  readonly spawner: ChildProcessSpawner.ChildProcessSpawner["Service"];
  readonly parentScope: Scope.Scope;
  readonly command: string;
  readonly args: ReadonlyArray<string>;
  readonly cwd: string;
  readonly env: Readonly<Record<string, string>>;
  readonly onNotification: (method: string, params: unknown) => Effect.Effect<void>;
}): Effect.fn.Return<LspRpcClient, LspError> {
  const childScope = yield* Scope.fork(params.parentScope);
  const stdinQueue = yield* Queue.unbounded<Uint8Array, Cause.Done>();
  const pending = new Map<number, PendingEntry>();
  const proc = ChildProcess.make(params.command, params.args, {
    cwd: params.cwd,
    env: params.env,
    extendEnv: false,
    stdin: { stream: Stream.fromQueue(stdinQueue), endOnDone: true },
  });
  const child = yield* params.spawner.spawn(proc).pipe(
    Scope.provide(childScope),
    Effect.tapError(() => Scope.close(childScope, Exit.void)),
    Effect.mapError((error) =>
      LspError.make({
        message: `Failed to start LSP server '${params.command} ${Arr.join(params.args, " ")}': ${formatUnknownError(error)}`,
      }),
    ),
  );
  const sendRaw = makeSendRaw(stdinQueue);
  yield* Effect.forkIn(
    pumpStdoutFrames({
      stdout: child.stdout,
      pending,
      sendRaw: (payload) => sendRaw(payload).pipe(Effect.ignore),
      onNotification: params.onNotification,
    }),
    childScope,
  );
  yield* child.stderr.pipe(Stream.runDrain, Effect.ignore, Effect.forkIn(childScope));
  return buildClientApi({ childScope, stdinQueue, pending, sendRaw });
});
