// @effect-diagnostics-next-line nodeBuiltinImport:off
import { createHash } from "node:crypto";
import { homedir } from "node:os";

import {
  Array as Arr,
  ByteSize,
  Duration,
  Effect,
  type FileSystem,
  Option,
  type Path,
  Schema,
  Stream,
  String as Str,
} from "effect";
import { ChildProcess, type ChildProcessSpawner } from "effect/process";

import { formatUnknownError } from "../shared/errors";
import { scrubbedHostEnv } from "../workspace/env-scrub";

export const SHADOW_REF = "refs/heads/checkpoints";
const GIT_TIMEOUT = Duration.seconds(20);

const EXCLUDED_DIRS = new Set([".git", "node_modules"]);
const EXCLUDED_HARNESS_SUBDIRS = new Set(["outputs", "traces"]);

const EXCLUDE_FILE_CONTENT = Arr.join(
  [".git/", "node_modules/", ".harness/outputs/", ".harness/traces/", ""],
  "\n",
);

export class CheckpointError extends Schema.TaggedError<CheckpointError>()("CheckpointError", {
  message: Schema.String,
}) {}

export interface ShadowGitEnv {
  readonly shadowDir: string;
  readonly rootRealPath: string;
  readonly indexFile?: string | undefined;
}

export interface CheckpointEntry {
  readonly id: string;
  readonly shortId: string;
  readonly timestamp: string;
  readonly label: string;
}

export interface CreateCheckpointResult {
  readonly id: string;
  readonly shortId: string;
  readonly label: string;
  readonly skipped: boolean;
}

export interface RestoreCheckpointResult {
  readonly restoredId: string;
  readonly preRestoreId: string;
  readonly removedFiles: number;
}

/** @stability unstable */
export const shadowRepoDir = (params: {
  readonly pathService: Path.Path;
  readonly rootRealPath: string;
}): string => {
  const { pathService, rootRealPath } = params;
  // @effect-diagnostics-next-line processEnv:off
  const overrideBase = process.env["HARNESS_CHECKPOINT_DIR"];
  // @effect-diagnostics-next-line processEnv:off
  const xdgCache = process.env["XDG_CACHE_HOME"];
  const baseDir =
    overrideBase !== undefined && Str.trim(overrideBase).length > 0
      ? overrideBase
      : xdgCache !== undefined && Str.trim(xdgCache).length > 0
        ? pathService.join(xdgCache, "web-agent-harness", "checkpoints")
        : pathService.join(homedir(), ".cache", "web-agent-harness", "checkpoints");
  const digest = Str.slice(0, 24)(createHash("sha256").update(rootRealPath).digest("hex"));
  return pathService.join(baseDir, `${digest}.git`);
};

const buildShadowGitEnv = (env: ShadowGitEnv, bare = false): Record<string, string> => ({
  ...scrubbedHostEnv(),
  ...(bare
    ? {}
    : {
        GIT_DIR: env.shadowDir,
        GIT_WORK_TREE: env.rootRealPath,
        ...(env.indexFile === undefined ? {} : { GIT_INDEX_FILE: env.indexFile }),
      }),
  GIT_TERMINAL_PROMPT: "0",
  NO_COLOR: "1",
  GIT_AUTHOR_NAME: "web-agent-harness",
  GIT_AUTHOR_EMAIL: "harness@local",
  GIT_COMMITTER_NAME: "web-agent-harness",
  GIT_COMMITTER_EMAIL: "harness@local",
});

/** @stability unstable */
export const runShadowGit = Effect.fn("ShadowCheckpoint.git")(function* (params: {
  readonly spawner: ChildProcessSpawner.ChildProcessSpawner["Service"];
  readonly env: ShadowGitEnv;
  readonly args: ReadonlyArray<string>;
  readonly bare?: boolean | undefined;
}): Effect.fn.Return<
  { readonly stdout: string; readonly output: string; readonly exitCode: number },
  CheckpointError
> {
  const { spawner, env, args, bare } = params;
  const run = Effect.scoped(
    Effect.gen(function* () {
      const handle = yield* spawner.spawn(
        ChildProcess.make("git", args, {
          cwd: env.rootRealPath,
          env: buildShadowGitEnv(env, bare === true),
          extendEnv: false,
        }),
      );
      const [stdoutChunks, stderrChunks] = yield* Effect.all(
        [
          handle.stdout.pipe(Stream.decodeText(), Stream.runCollect),
          handle.stderr.pipe(Stream.decodeText(), Stream.runCollect),
        ],
        { concurrency: "unbounded" },
      );
      const exitCode = yield* handle.exitCode;
      const stdout = Arr.join(stdoutChunks, "");
      const stderr = Arr.join(stderrChunks, "");
      const output =
        stderr.length > 0 && stdout.length > 0 ? `${stdout}\n${stderr}` : `${stdout}${stderr}`;
      return { stdout, output, exitCode: Number(exitCode) };
    }),
  );

  const outcome = yield* run.pipe(
    Effect.timeoutOption(GIT_TIMEOUT),
    Effect.mapError((error) => CheckpointError.make({ message: formatUnknownError(error) })),
  );
  if (Option.isNone(outcome)) {
    return yield* CheckpointError.make({ message: "Shadow git command timed out" });
  }
  return outcome.value;
});

/** @stability unstable */
export const requireShadowGit = Effect.fnUntraced(function* (params: {
  readonly spawner: ChildProcessSpawner.ChildProcessSpawner["Service"];
  readonly env: ShadowGitEnv;
  readonly args: ReadonlyArray<string>;
  readonly bare?: boolean | undefined;
}): Effect.fn.Return<string, CheckpointError> {
  const result = yield* runShadowGit(params);
  if (result.exitCode !== 0) {
    const detail = Str.trim(result.output);
    return yield* CheckpointError.make({
      message: detail.length > 0 ? detail : `Shadow git failed (${Arr.join(params.args, " ")})`,
    });
  }
  return result.stdout;
});

/** @stability unstable */
export const resolveShadowTip = (params: {
  readonly spawner: ChildProcessSpawner.ChildProcessSpawner["Service"];
  readonly env: ShadowGitEnv;
}): Effect.Effect<Option.Option<string>, CheckpointError> =>
  runShadowGit({
    spawner: params.spawner,
    env: params.env,
    args: ["rev-parse", "--verify", SHADOW_REF],
  }).pipe(
    Effect.map((res) =>
      res.exitCode === 0 && Str.trim(res.stdout).length > 0
        ? Option.some(Str.trim(res.stdout))
        : Option.none<string>(),
    ),
  );

/** @stability unstable */
export const resolveShadowTargetCommit = Effect.fnUntraced(function* (params: {
  readonly spawner: ChildProcessSpawner.ChildProcessSpawner["Service"];
  readonly env: ShadowGitEnv;
  readonly rawId: string | undefined;
}): Effect.fn.Return<string, CheckpointError> {
  const candidate =
    params.rawId === undefined || Str.trim(params.rawId).length === 0
      ? SHADOW_REF
      : Str.trim(params.rawId);
  if (Str.startsWith("-")(candidate) || /\s/u.test(candidate)) {
    return yield* CheckpointError.make({ message: `Invalid checkpoint id '${candidate}'` });
  }
  const res = yield* runShadowGit({
    spawner: params.spawner,
    env: params.env,
    args: ["rev-parse", "--verify", `${candidate}^{commit}`],
  });
  if (res.exitCode !== 0 || Str.trim(res.stdout).length === 0) {
    return yield* CheckpointError.make({
      message:
        candidate === SHADOW_REF
          ? "No checkpoints exist yet"
          : `Checkpoint '${candidate}' not found`,
    });
  }
  return Str.trim(res.stdout);
});

/** @stability unstable */
export const ensureShadowRepo = Effect.fn("ShadowCheckpoint.ensureRepo")(function* (params: {
  readonly fs: FileSystem.FileSystem;
  readonly pathService: Path.Path;
  readonly spawner: ChildProcessSpawner.ChildProcessSpawner["Service"];
  readonly env: ShadowGitEnv;
}): Effect.fn.Return<void, CheckpointError> {
  const { fs, pathService, spawner, env } = params;
  const headPath = pathService.join(env.shadowDir, "HEAD");
  const initialized = yield* fs.exists(headPath).pipe(Effect.orElseSucceed(() => false));
  if (!initialized) {
    yield* fs
      .makeDirectory(env.shadowDir, { recursive: true })
      .pipe(
        Effect.mapError((error) => CheckpointError.make({ message: formatUnknownError(error) })),
      );
    yield* requireShadowGit({ spawner, env, args: ["init", "--bare", env.shadowDir], bare: true });
  }
  const infoDir = pathService.join(env.shadowDir, "info");
  yield* fs.makeDirectory(infoDir, { recursive: true }).pipe(
    Effect.andThen(fs.writeFileString(pathService.join(infoDir, "exclude"), EXCLUDE_FILE_CONTENT)),
    Effect.mapError((error) => CheckpointError.make({ message: formatUnknownError(error) })),
  );
});

const shouldSkipSubdir = (relDir: string, name: string): boolean =>
  EXCLUDED_DIRS.has(name) || (relDir === ".harness" && EXCLUDED_HARNESS_SUBDIRS.has(name));

/** @stability unstable */
export const assertRepoWithinLimit = Effect.fn("ShadowCheckpoint.checkLimit")(function* (params: {
  readonly fs: FileSystem.FileSystem;
  readonly pathService: Path.Path;
  readonly rootRealPath: string;
  readonly maxFiles: number;
  readonly maxBytes: number;
}): Effect.fn.Return<void, CheckpointError> {
  const { fs, pathService, rootRealPath, maxFiles, maxBytes } = params;
  const queue: Array<string> = [rootRealPath];
  let files = 0;
  let bytes = 0;

  while (queue.length > 0) {
    const current = queue.shift();
    if (current === undefined) {
      break;
    }
    const relDir = Str.replaceAll("\\", "/")(pathService.relative(rootRealPath, current));
    const entries = yield* fs
      .readDirectoryEntries(current)
      .pipe(Effect.orElseSucceed((): ReadonlyArray<FileSystem.DirectoryEntry> => []));
    for (const entry of entries) {
      if (entry.type === "Directory") {
        if (!shouldSkipSubdir(relDir, entry.name)) {
          queue.push(pathService.join(current, entry.name));
        }
        continue;
      }
      if (entry.type !== "File") {
        continue;
      }
      files += 1;
      if (files > maxFiles) {
        return yield* CheckpointError.make({
          message: `Workspace exceeds checkpoint file limit (${maxFiles} files)`,
        });
      }
      const stat = yield* fs.lstat(pathService.join(current, entry.name)).pipe(Effect.option);
      if (Option.isSome(stat)) {
        bytes += Number(ByteSize.toBigInt(stat.value.size));
        if (bytes > maxBytes) {
          return yield* CheckpointError.make({
            message: `Workspace exceeds checkpoint size limit (${maxBytes} bytes)`,
          });
        }
      }
    }
  }
});
