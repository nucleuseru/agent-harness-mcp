import {
  Array as Arr,
  Duration,
  Effect,
  Layer,
  Logger,
  type LogLevel,
  Option,
  Predicate,
  Record as Rec,
  References,
  Schema,
  String as Str,
} from "effect";
import { FetchHttpClient, HttpRouter, HttpServerRequest } from "effect/http";
import { Otlp, OtlpSerialization } from "effect/observability";

import { type TrajectoryEntry, TrajectoryLogger, type TrajectoryLoggerService } from "./trajectory";

export { type TrajectoryEntry, TrajectoryLogger, type TrajectoryLoggerService };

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
      yield* Effect.logInfo("HTTP request completed", {
        method: request.method,
        path: request.url,
        mcpMethod,
        ...(toolName === undefined ? {} : { toolName }),
        status: response.status,
        durationMs: Math.round(Duration.toMillis(duration)),
        session,
      });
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

export const parseLogLevel = (raw: string): LogLevel.LogLevel =>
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

const hasExplicitOtlpSignalExporter = (
  env: Readonly<Record<string, string | undefined>>,
): boolean =>
  Arr.some(
    ["OTEL_TRACES_EXPORTER", "OTEL_LOGS_EXPORTER", "OTEL_METRICS_EXPORTER"],
    (key) => Predicate.isString(env[key]) && Str.trim(env[key]).length > 0,
  );

/**
 * Opt-in Effect v4 OTLP observability layer activated whenever `OTEL_EXPORTER_OTLP_ENDPOINT`
 * is set in the environment. Zero external OTel dependencies.
 *
 * @stability unstable
 */
export const makeOtlpLayer = (
  envOverride?: Readonly<Record<string, string | undefined>>,
): Layer.Layer<never> => {
  const env: Readonly<Record<string, string | undefined>> =
    envOverride ??
    Rec.fromEntries(Arr.filter(Rec.toEntries(process.env), (entry) => entry[1] !== undefined));
  const endpoint = env["OTEL_EXPORTER_OTLP_ENDPOINT"];
  if (!Predicate.isString(endpoint) || Str.trim(endpoint).length === 0) {
    return Layer.empty;
  }
  const resource = { serviceName: "web-agent-harness", serviceVersion: "0.0.0" };
  const baseLayer = hasExplicitOtlpSignalExporter(env)
    ? Otlp.layerFromConfig({ resource, loggerMergeWithExisting: true }).pipe(
        Layer.provide(OtlpSerialization.layerJson),
        Layer.provide(FetchHttpClient.layer),
      )
    : Otlp.layerJson({
        baseUrl: Str.trim(endpoint),
        resource,
        loggerMergeWithExisting: true,
      }).pipe(Layer.provide(FetchHttpClient.layer));

  return baseLayer.pipe(Layer.catchCause(() => Layer.empty));
};
