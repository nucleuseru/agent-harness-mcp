import {
  Array as Arr,
  Duration,
  Effect,
  Layer,
  Logger,
  type LogLevel,
  Option,
  Predicate,
  References,
  Schema,
  String as Str,
} from "effect";
import { HttpRouter, HttpServerRequest } from "effect/http";

import {
  computeToolDiffStat,
  formatFullToolArgs,
  formatFullToolOutput,
  type HarnessEvent,
  HarnessEventBus,
  type HarnessEventBusService,
  summarizeToolArgs,
  summarizeToolOutput,
} from "./events";

export {
  computeToolDiffStat,
  formatFullToolArgs,
  formatFullToolOutput,
  type HarnessEvent,
  HarnessEventBus,
  type HarnessEventBusService,
  summarizeToolArgs,
  summarizeToolOutput,
};

const SESSION_PREFIX_LENGTH = 8;

const sessionPrefixFromHeader = (header: string | undefined): string =>
  header === undefined || Str.trim(header).length === 0
    ? "none"
    : Str.slice(0, SESSION_PREFIX_LENGTH)(Str.trim(header));

export const currentSessionPrefix: Effect.Effect<string> = Effect.serviceOption(
  HttpServerRequest.HttpServerRequest,
).pipe(
  Effect.map((reqOpt) =>
    Option.isSome(reqOpt)
      ? sessionPrefixFromHeader(reqOpt.value.headers["mcp-session-id"])
      : "none",
  ),
);

const JsonRpcMetaSchema = Schema.Struct({
  method: Schema.optional(Schema.String),
  params: Schema.optional(
    Schema.Struct({
      name: Schema.optional(Schema.String),
    }),
  ),
});

const decodeJsonRpcMeta = Schema.decodeUnknownOption(JsonRpcMetaSchema);

const extractMcpRequestMeta = (
  request: HttpServerRequest.HttpServerRequest,
): Effect.Effect<{ readonly mcpMethod: string; readonly toolName: string | undefined }> => {
  const headerFallback = request.headers["mcp-method"];
  if (request.method !== "POST") {
    return Effect.succeed({ mcpMethod: headerFallback ?? "http", toolName: undefined });
  }
  return request.json.pipe(
    Effect.map((body) => {
      const target = Arr.isArray(body) ? body[0] : body;
      const decoded = decodeJsonRpcMeta(target);
      if (Option.isNone(decoded)) {
        return { mcpMethod: headerFallback ?? "unknown", toolName: undefined };
      }
      const mcpMethod = decoded.value.method ?? headerFallback ?? "unknown";
      const toolName = mcpMethod === "tools/call" ? decoded.value.params?.name : undefined;
      return { mcpMethod, toolName };
    }),
    Effect.orElseSucceed(() => ({ mcpMethod: headerFallback ?? "unknown", toolName: undefined })),
  );
};

/**
 * HTTP middleware logging request method, path, MCP method, status, duration, session prefix,
 * and client-abort interrupts.
 *
 * @stability unstable
 */
export const httpLoggingMiddleware = HttpRouter.use((router) =>
  router.addGlobalMiddleware((next) =>
    Effect.gen(function* () {
      const request = yield* HttpServerRequest.HttpServerRequest;
      const session = sessionPrefixFromHeader(request.headers["mcp-session-id"]);
      const { mcpMethod, toolName } = yield* extractMcpRequestMeta(request);
      const [duration, response] = yield* Effect.timed(
        next.pipe(
          Effect.onInterrupt(() =>
            Effect.logWarning("HTTP request aborted", {
              method: request.method,
              path: request.url,
              mcpMethod,
              ...(toolName === undefined ? {} : { toolName }),
              session,
            }),
          ),
        ),
      );
      const durationMs = Math.round(Duration.toMillis(duration));
      yield* Effect.logInfo("HTTP request completed", {
        method: request.method,
        path: request.url,
        mcpMethod,
        ...(toolName === undefined ? {} : { toolName }),
        status: response.status,
        durationMs,
        session,
      });
      const maybeBus = yield* Effect.serviceOption(HarnessEventBus);
      if (Option.isSome(maybeBus)) {
        yield* maybeBus.value.publish({
          kind: "session_event",
          sessionPrefix: session,
          mcpMethod,
          status: response.status,
          durationMs,
        });
      }
      return response;
    }),
  ),
);

const LEVEL_MAP: Readonly<Record<string, LogLevel.LogLevel>> = {
  all: "All",
  trace: "Trace",
  debug: "Debug",
  info: "Info",
  warn: "Warn",
  error: "Error",
  fatal: "Fatal",
  none: "None",
};

const parseLogLevel = (raw: string): LogLevel.LogLevel =>
  LEVEL_MAP[Str.toLowerCase(Str.trim(raw))] ?? "Info";

const stderrLogger = Logger.map(Logger.formatLogFmt, (line) => {
  process.stderr.write(`${line}\n`);
});

/**
 * Configures structured stderr logging with `--quiet` and `--log-level` filtering.
 *
 * @stability unstable
 */
export const makeCliLoggerLayer = (options: {
  readonly quiet?: boolean | undefined;
  readonly logLevel?: string | undefined;
}) => {
  const minLevel: LogLevel.LogLevel =
    options.quiet === true ? "Error" : parseLogLevel(options.logLevel ?? "info");
  return Layer.mergeAll(
    Logger.layer([stderrLogger]),
    Layer.succeed(References.MinimumLogLevel, minLevel),
  );
};

const formatLogPart = (part: unknown): string => (Predicate.isString(part) ? part : `${part}`);

/**
 * Silences stderr logging in TUI mode and forwards warn/error logs to the TUI event bus.
 *
 * @stability unstable
 */
export const makeTuiLoggerLayer = (eventBus: HarnessEventBusService) => {
  const tuiLogger = Logger.make(({ date, logLevel, message }) => {
    const text = Arr.isArray(message)
      ? Arr.join(Arr.map(message, formatLogPart), " ")
      : formatLogPart(message);
    Effect.runFork(
      eventBus.publish({
        kind: "log_event",
        level: logLevel,
        message: text,
        timestampMs: date.getTime(),
      }),
    );
  });
  return Layer.mergeAll(
    Logger.layer([tuiLogger]),
    Layer.succeed(References.MinimumLogLevel, "Warn"),
  );
};
