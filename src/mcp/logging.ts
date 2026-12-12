// @effect-diagnostics-next-line nodeBuiltinImport:off
import { createHash } from "node:crypto";

import {
  Array as Arr,
  Context,
  DateTime,
  Duration,
  Effect,
  FileSystem,
  Layer,
  Logger,
  type LogLevel,
  Option,
  Path,
  Predicate,
  Record as Rec,
  References,
  Schema,
  String as Str,
} from "effect";
import { FetchHttpClient, HttpRouter, HttpServerRequest } from "effect/http";
import { Otlp, OtlpSerialization } from "effect/observability";

import { WorkspaceGuard } from "../workspace/confinement";
import { hostSecretValues, redactSecrets } from "../workspace/env-scrub";

const TRACES_DIRECTORY = ".harness/traces";
const SESSION_PREFIX_LENGTH = 8;
const ARG_DIGEST_LENGTH = 16;

const UnknownFromJsonString = Schema.fromJsonString(Schema.Unknown);

export interface TrajectoryEntry {
  readonly tool: string;
  readonly args: unknown;
  readonly durationMs: number;
  readonly rawBytes: number;
  readonly outputBytes: number;
  readonly isError: boolean;
  readonly loopLevel: "none" | "nudge" | "break";
  readonly sessionPrefix?: string | undefined;
}

export interface TrajectoryLoggerService {
  readonly record: (entry: TrajectoryEntry) => Effect.Effect<void>;
}

const formatDateYmd = (now: DateTime.Utc): string => now.pipe(DateTime.formatIso, Str.slice(0, 10));

const redactAndDigestArgs = (
  args: unknown,
  secrets: ReadonlyArray<string>,
): Effect.Effect<string> =>
  Schema.encodeEffect(UnknownFromJsonString)(args).pipe(
    Effect.orElseSucceed(() => String(args)),
    Effect.map((serialized) => {
      const redacted = redactSecrets({ text: serialized, secretValues: secrets });
      return Str.slice(0, ARG_DIGEST_LENGTH)(createHash("sha256").update(redacted).digest("hex"));
    }),
  );

const ensureTracesGitignore = Effect.fnUntraced(function* (
  fs: FileSystem.FileSystem,
  pathService: Path.Path,
  directory: string,
) {
  const ignorePath = pathService.join(directory, ".gitignore");
  const exists = yield* fs.exists(ignorePath).pipe(Effect.orElseSucceed(() => false));
  if (!exists) {
    yield* fs.writeFileString(ignorePath, "*\n");
  }
});

const appendTrajectoryLine = Effect.fnUntraced(function* (deps: {
  readonly fs: FileSystem.FileSystem;
  readonly pathService: Path.Path;
  readonly rootRealPath: string;
  readonly secrets: ReadonlyArray<string>;
  readonly entry: TrajectoryEntry;
}) {
  const { fs, pathService, rootRealPath, secrets, entry } = deps;
  const now = yield* DateTime.now;
  const timestamp = DateTime.formatIso(now);
  const datePart = formatDateYmd(now);
  const argDigest = yield* redactAndDigestArgs(entry.args, secrets);
  const record = {
    timestamp,
    sessionPrefix: entry.sessionPrefix ?? "none",
    tool: entry.tool,
    argDigest,
    durationMs: entry.durationMs,
    rawBytes: entry.rawBytes,
    outputBytes: entry.outputBytes,
    isError: entry.isError,
    loopLevel: entry.loopLevel,
  };
  const encoded = yield* Schema.encodeEffect(UnknownFromJsonString)(record);
  const directory = pathService.join(rootRealPath, TRACES_DIRECTORY);
  const filePath = pathService.join(directory, `${datePart}.jsonl`);
  yield* fs.makeDirectory(directory, { recursive: true });
  yield* ensureTracesGitignore(fs, pathService, directory).pipe(Effect.ignore);
  yield* fs.writeFileString(filePath, `${encoded}\n`, { flag: "a" });
});

/**
 * Writes append-only JSONL trajectory records to `.harness/traces/YYYY-MM-DD.jsonl`.
 *
 * @stability unstable
 */
export class TrajectoryLogger extends Context.Service<TrajectoryLogger, TrajectoryLoggerService>()(
  "web-agent-harness/mcp/logging/TrajectoryLogger",
) {
  /** @stability unstable */
  static readonly layer: Layer.Layer<
    TrajectoryLogger,
    never,
    FileSystem.FileSystem | Path.Path | WorkspaceGuard
  > = Layer.effect(
    TrajectoryLogger,
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const pathService = yield* Path.Path;
      const guard = yield* WorkspaceGuard;
      const secrets = hostSecretValues();
      return TrajectoryLogger.of({
        record: (entry) =>
          appendTrajectoryLine({
            fs,
            pathService,
            rootRealPath: guard.rootRealPath,
            secrets,
            entry,
          }).pipe(Effect.ignore),
      });
    }),
  );
}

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
