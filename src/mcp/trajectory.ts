// @effect-diagnostics-next-line nodeBuiltinImport:off
import { createHash } from "node:crypto";

import { Context, DateTime, Effect, FileSystem, Layer, Path, Schema, String as Str } from "effect";

import { WorkspaceGuard } from "../workspace/confinement";
import { hostSecretValues, redactSecrets } from "../workspace/env-scrub";

const TRACES_DIRECTORY = ".harness/traces";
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
  readonly mutated?: boolean | undefined;
  readonly scopeDrift?: boolean | undefined;
  readonly passedVerify?: boolean | undefined;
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
    mutated: entry.mutated ?? false,
    scopeDrift: entry.scopeDrift ?? false,
    passedVerify: entry.passedVerify ?? false,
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
  "web-agent-harness/mcp/trajectory/TrajectoryLogger",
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
