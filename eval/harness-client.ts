import {
  Array as Arr,
  Effect,
  FileSystem,
  Layer,
  Option,
  Path,
  Result,
  Schema,
  String as Str,
} from "effect";
import { HttpRouter, HttpServer } from "effect/http";

import { makeMcpRoutesLayer, type ServerConfig } from "../src/mcp/server";
import { formatUnknownError } from "../src/shared/errors";
import { EvalError } from "./metrics";

export interface EvalToolResult {
  readonly isError: boolean;
  readonly text: string;
}

export type EvalHandler = (request: Request) => Promise<Response>;

export interface EvalSession {
  readonly dir: string;
  readonly handler: EvalHandler;
  readonly sessionId: string | null;
  readonly call: (name: string, args: Record<string, unknown>) => Effect.Effect<EvalToolResult>;
}

const UnknownFromJsonString = Schema.fromJsonString(Schema.Unknown);

const JsonRpcResultSchema = Schema.Struct({
  result: Schema.optional(
    Schema.Struct({
      isError: Schema.optional(Schema.Boolean),
      content: Schema.Struct({
        type: Schema.String,
        text: Schema.optional(Schema.String),
      }).pipe(Schema.Array, Schema.optional),
    }),
  ),
  error: Schema.optional(Schema.Struct({ message: Schema.String })),
});

const decodeJsonRpcResult = Schema.decodeUnknownOption(JsonRpcResultSchema);

const makeEvalServerConfig = (cwd: string): ServerConfig => ({
  cwd,
  host: "127.0.0.1",
  port: 3000,
  path: "/mcp",
  readOnly: false,
  allowedOrigins: ["https://gemini.google.com"],
});

const postEvalMcp = Effect.fnUntraced(function* (params: {
  readonly handler: EvalHandler;
  readonly body: unknown;
  readonly sessionId?: string | null;
}): Effect.fn.Return<{ readonly sessionId: string | null; readonly parsed: unknown }, EvalError> {
  const headers: Record<string, string> = {
    "content-type": "application/json",
    accept: "application/json, text/event-stream",
    "mcp-protocol-version": "2025-11-25",
  };
  if (params.sessionId !== undefined && params.sessionId !== null) {
    headers["mcp-session-id"] = params.sessionId;
  }
  const encodedBody = yield* Schema.encodeEffect(UnknownFromJsonString)(params.body).pipe(
    Effect.mapError((error) => EvalError.make({ message: formatUnknownError(error) })),
  );
  const response = yield* Effect.tryPromise({
    try: () =>
      params.handler(
        new Request("http://localhost/mcp", { method: "POST", headers, body: encodedBody }),
      ),
    catch: (error) => EvalError.make({ message: formatUnknownError(error) }),
  });
  const rawText = yield* Effect.tryPromise({
    try: () => response.text(),
    catch: (error) => EvalError.make({ message: formatUnknownError(error) }),
  });
  const dataLine = Arr.findFirst(Str.split("\n")(rawText), Str.startsWith("data: "));
  const payload = Option.match(dataLine, {
    onNone: () => rawText,
    onSome: (line) => Str.slice("data: ".length)(line),
  });
  const parsed =
    Str.trim(payload).length === 0
      ? undefined
      : yield* Schema.decodeEffect(UnknownFromJsonString)(payload).pipe(
          Effect.mapError((error) => EvalError.make({ message: formatUnknownError(error) })),
        );
  return { sessionId: response.headers.get("mcp-session-id"), parsed };
});

const makeEvalToolCaller = (
  handler: EvalHandler,
  sessionId: string | null,
): EvalSession["call"] => {
  let nextId = 2;
  return (name, args) =>
    Effect.gen(function* () {
      const id = nextId;
      nextId += 1;
      const { parsed } = yield* postEvalMcp({
        handler,
        body: { jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: args } },
        sessionId,
      });
      const decoded = decodeJsonRpcResult(parsed);
      if (Option.isNone(decoded)) {
        return { isError: true, text: "Invalid JSON-RPC response" };
      }
      if (decoded.value.error !== undefined) {
        return { isError: true, text: decoded.value.error.message };
      }
      const res = decoded.value.result;
      const texts = Arr.filterMap(res?.content ?? [], (b) =>
        b.type === "text" && b.text !== undefined ? Result.succeed(b.text) : Result.failVoid,
      );
      return { isError: res?.isError ?? false, text: Arr.join(texts, "\n") };
    }).pipe(Effect.orElseSucceed(() => ({ isError: true, text: "Eval MCP call failed" })));
};

/** @stability unstable */
export const createEvalSession = Effect.fn("EvalClient.createSession")(function* (params: {
  readonly dir: string;
}) {
  const app = yield* Effect.acquireRelease(
    Effect.sync(() =>
      HttpRouter.toWebHandler(
        makeMcpRoutesLayer(makeEvalServerConfig(params.dir)).pipe(
          Layer.provide(HttpServer.layerServices),
        ),
      ),
    ),
    (h) => Effect.promise(() => h.dispose()),
  );
  const init = yield* postEvalMcp({
    handler: app.handler,
    body: {
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: "2025-11-25",
        capabilities: {},
        clientInfo: { name: "eval-runner", version: "1.0.0" },
      },
    },
  });
  const sessionId = init.sessionId;
  yield* postEvalMcp({
    handler: app.handler,
    body: { jsonrpc: "2.0", method: "notifications/initialized" },
    sessionId,
  });

  return {
    dir: params.dir,
    handler: app.handler,
    sessionId,
    call: makeEvalToolCaller(app.handler, sessionId),
  } satisfies EvalSession;
});

/** @stability unstable */
export const writeWorkspaceFile = Effect.fnUntraced(function* (
  dir: string,
  relPath: string,
  content: string,
): Effect.fn.Return<void, EvalError, FileSystem.FileSystem | Path.Path> {
  const fs = yield* FileSystem.FileSystem;
  const pathService = yield* Path.Path;
  const target = pathService.join(dir, relPath);
  yield* fs.makeDirectory(pathService.dirname(target), { recursive: true }).pipe(
    Effect.andThen(fs.writeFileString(target, content)),
    Effect.mapError((error) => EvalError.make({ message: formatUnknownError(error) })),
  );
});

/** @stability unstable */
export const readWorkspaceFile = Effect.fnUntraced(function* (
  dir: string,
  relPath: string,
): Effect.fn.Return<string, EvalError, FileSystem.FileSystem | Path.Path> {
  const fs = yield* FileSystem.FileSystem;
  const pathService = yield* Path.Path;
  return yield* fs
    .readFileString(pathService.join(dir, relPath), "utf8")
    .pipe(Effect.mapError((error) => EvalError.make({ message: formatUnknownError(error) })));
});
