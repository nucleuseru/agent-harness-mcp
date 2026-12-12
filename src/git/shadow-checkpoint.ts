import {
  Array as Arr,
  Context,
  Effect,
  FileSystem,
  Layer,
  Number as Num,
  Option,
  Path,
  Result,
  Semaphore,
  String as Str,
} from "effect";
import { ChildProcessSpawner } from "effect/process";

import { isProtectedWritePath } from "../fs/protected-paths";
import {
  DEFAULT_RESOLVED_CONFIG,
  type ResolvedHarnessConfig,
  WorkspaceConfig,
} from "../workspace/config";
import { WorkspaceGuard } from "../workspace/confinement";
import {
  assertRepoWithinLimit,
  type CheckpointEntry,
  CheckpointError,
  type CreateCheckpointResult,
  ensureShadowRepo,
  requireShadowGit,
  resolveShadowTargetCommit,
  resolveShadowTip,
  type RestoreCheckpointResult,
  SHADOW_REF,
  type ShadowGitEnv,
  shadowRepoDir,
} from "./shadow-store";

export {
  type CheckpointEntry,
  CheckpointError,
  type CreateCheckpointResult,
  type RestoreCheckpointResult,
};

const DEFAULT_LIST_LIMIT = 20;
const MAX_LIST_LIMIT = 100;
const FIELD_SEP = "\u001F";

export interface ShadowCheckpointService {
  readonly create: (
    label?: string,
    options?: { readonly auto?: boolean | undefined },
  ) => Effect.Effect<CreateCheckpointResult, CheckpointError>;
  readonly autoCheckpoint: (reason: string) => Effect.Effect<Option.Option<CreateCheckpointResult>>;
  readonly list: (limit?: number) => Effect.Effect<ReadonlyArray<CheckpointEntry>, CheckpointError>;
  readonly diff: (id?: string) => Effect.Effect<string, CheckpointError>;
  readonly restore: (id: string) => Effect.Effect<RestoreCheckpointResult, CheckpointError>;
}

interface ShadowDeps {
  readonly fs: FileSystem.FileSystem;
  readonly pathService: Path.Path;
  readonly spawner: ChildProcessSpawner.ChildProcessSpawner["Service"];
  readonly config: ResolvedHarnessConfig;
  readonly env: ShadowGitEnv;
  readonly semaphore: Semaphore.Semaphore;
}

const git = (
  deps: ShadowDeps,
  args: ReadonlyArray<string>,
): Effect.Effect<string, CheckpointError> =>
  requireShadowGit({ spawner: deps.spawner, env: deps.env, args });

const treeOfCommit = (deps: ShadowDeps, commit: string): Effect.Effect<string, CheckpointError> =>
  git(deps, ["rev-parse", `${commit}^{tree}`]).pipe(Effect.map(Str.trim));

const createUnlocked = Effect.fn("ShadowCheckpoint.create")(function* (
  deps: ShadowDeps,
  label: string,
  auto: boolean,
): Effect.fn.Return<CreateCheckpointResult, CheckpointError> {
  yield* assertRepoWithinLimit({
    fs: deps.fs,
    pathService: deps.pathService,
    rootRealPath: deps.env.rootRealPath,
    maxFiles: deps.config.checkpointsMaxFiles,
    maxBytes: deps.config.checkpointsMaxBytes,
  });
  yield* ensureShadowRepo({
    fs: deps.fs,
    pathService: deps.pathService,
    spawner: deps.spawner,
    env: deps.env,
  });
  yield* git(deps, ["add", "-A"]);
  const rawTree = yield* git(deps, ["write-tree"]);
  const tree = Str.trim(rawTree);
  const tip = yield* resolveShadowTip({ spawner: deps.spawner, env: deps.env });
  if (auto && Option.isSome(tip) && (yield* treeOfCommit(deps, tip.value)) === tree) {
    return { id: tip.value, shortId: Str.slice(0, 8)(tip.value), label, skipped: true };
  }
  const commitArgs = Option.isSome(tip)
    ? ["commit-tree", tree, "-p", tip.value, "-m", label]
    : ["commit-tree", tree, "-m", label];
  const rawCommit = yield* git(deps, commitArgs);
  const commit = Str.trim(rawCommit);
  yield* git(deps, ["update-ref", SHADOW_REF, commit]);
  return { id: commit, shortId: Str.slice(0, 8)(commit), label, skipped: false };
});

const listUnlocked = Effect.fn("ShadowCheckpoint.list")(function* (
  deps: ShadowDeps,
  limit = DEFAULT_LIST_LIMIT,
): Effect.fn.Return<ReadonlyArray<CheckpointEntry>, CheckpointError> {
  const exists = yield* deps.fs
    .exists(deps.pathService.join(deps.env.shadowDir, "HEAD"))
    .pipe(Effect.orElseSucceed(() => false));
  if (!exists) {
    return [];
  }
  const tip = yield* resolveShadowTip({ spawner: deps.spawner, env: deps.env });
  if (Option.isNone(tip)) {
    return [];
  }
  const safeLimit = Number.isFinite(limit) ? limit : DEFAULT_LIST_LIMIT;
  const capped = Num.clamp(Math.floor(safeLimit), { minimum: 1, maximum: MAX_LIST_LIMIT });
  const raw = yield* requireShadowGit({
    spawner: deps.spawner,
    env: deps.env,
    args: [
      "log",
      SHADOW_REF,
      `--format=%H${FIELD_SEP}%h${FIELD_SEP}%cI${FIELD_SEP}%s`,
      "-n",
      `${capped}`,
    ],
  });
  return Arr.filterMap(Str.split("\n")(Str.trim(raw)), (line) => {
    const [id, shortId, timestamp, label] = Str.split(FIELD_SEP)(line);
    return id !== undefined &&
      shortId !== undefined &&
      timestamp !== undefined &&
      label !== undefined
      ? Result.succeed({ id, shortId, timestamp, label })
      : Result.failVoid;
  });
});

const diffUnlocked = Effect.fn("ShadowCheckpoint.diff")(function* (
  deps: ShadowDeps,
  id?: string,
): Effect.fn.Return<string, CheckpointError> {
  const target = yield* resolveShadowTargetCommit({
    spawner: deps.spawner,
    env: deps.env,
    rawId: id,
  });
  const tmpIndex = deps.pathService.join(deps.env.shadowDir, "diff.index");
  const tmpEnv: ShadowGitEnv = { ...deps.env, indexFile: tmpIndex };
  return yield* Effect.ensuring(
    Effect.gen(function* () {
      yield* requireShadowGit({ spawner: deps.spawner, env: tmpEnv, args: ["add", "-A"] });
      const raw = yield* requireShadowGit({
        spawner: deps.spawner,
        env: tmpEnv,
        args: ["diff", "--no-color", "--cached", target],
      });
      const trimmed = Str.trimEnd(raw);
      return trimmed.length === 0 ? "(no changes since checkpoint)" : trimmed;
    }),
    deps.fs.remove(tmpIndex, { force: true }).pipe(Effect.ignore),
  );
});

const removeAddedFiles = Effect.fnUntraced(function* (
  deps: ShadowDeps,
  targetCommit: string,
  preRestoreCommit: string,
) {
  const addedRaw = yield* git(deps, [
    "-c",
    "core.quotePath=false",
    "diff",
    "-z",
    "--name-only",
    "--diff-filter=A",
    targetCommit,
    preRestoreCommit,
  ]);
  const addedPaths = Arr.filter(Str.split("\0")(addedRaw), (p) => p.length > 0);
  let removed = 0;
  for (const rel of addedPaths) {
    if (
      isProtectedWritePath({ relativePath: rel, extraProtectedPaths: deps.config.protectedPaths })
    ) {
      continue;
    }
    const full = deps.pathService.join(deps.env.rootRealPath, rel);
    yield* deps.fs.remove(full, { force: true }).pipe(Effect.ignore);
    removed += 1;
  }
  return removed;
});

const restoreUnlocked = Effect.fn("ShadowCheckpoint.restore")(function* (
  deps: ShadowDeps,
  id: string,
): Effect.fn.Return<RestoreCheckpointResult, CheckpointError> {
  const targetCommit = yield* resolveShadowTargetCommit({
    spawner: deps.spawner,
    env: deps.env,
    rawId: id,
  });
  const preRestore = yield* createUnlocked(
    deps,
    `pre-restore before ${Str.slice(0, 8)(targetCommit)}`,
    false,
  );
  const removedFiles = yield* removeAddedFiles(deps, targetCommit, preRestore.id);
  yield* git(deps, ["read-tree", targetCommit]);
  yield* git(deps, ["checkout-index", "--all", "--force"]);
  return {
    restoredId: targetCommit,
    preRestoreId: preRestore.id,
    removedFiles,
  };
});

const makeShadowCheckpointService = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const pathService = yield* Path.Path;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const guard = yield* WorkspaceGuard;
  const maybeConfig = yield* Effect.serviceOption(WorkspaceConfig);
  const config = Option.getOrElse(maybeConfig, () => DEFAULT_RESOLVED_CONFIG);
  const semaphore = yield* Semaphore.make(1);
  const deps: ShadowDeps = {
    fs,
    pathService,
    spawner,
    config,
    env: {
      shadowDir: shadowRepoDir({ pathService, rootRealPath: guard.rootRealPath }),
      rootRealPath: guard.rootRealPath,
    },
    semaphore,
  };

  return ShadowCheckpoint.of({
    create: (label, options) =>
      semaphore.withPermit(
        createUnlocked(
          deps,
          label !== undefined && Str.trim(label).length > 0 ? Str.trim(label) : "manual checkpoint",
          options?.auto ?? false,
        ),
      ),
    autoCheckpoint: (reason) =>
      config.checkpointsEnabled
        ? semaphore.withPermit(createUnlocked(deps, `auto: ${reason}`, true)).pipe(
            Effect.asSome,
            Effect.tapError((error) =>
              Effect.logWarning(`Auto-checkpoint skipped (${reason}): ${error.message}`),
            ),
            Effect.orElseSucceed(() => Option.none<CreateCheckpointResult>()),
          )
        : Effect.succeedNone,
    list: (limit) => semaphore.withPermit(listUnlocked(deps, limit)),
    diff: (id) => semaphore.withPermit(diffUnlocked(deps, id)),
    restore: (id) => semaphore.withPermit(restoreUnlocked(deps, id)),
  });
});

/**
 * Maintains an isolated bare shadow Git repository outside workspace `.git` for reversible
 * checkpoints without polluting the developer's repository history or stash.
 *
 * @stability unstable
 */
export class ShadowCheckpoint extends Context.Service<ShadowCheckpoint, ShadowCheckpointService>()(
  "web-agent-harness/git/shadow-checkpoint/ShadowCheckpoint",
) {
  /** @stability unstable */
  static readonly layer: Layer.Layer<
    ShadowCheckpoint,
    never,
    FileSystem.FileSystem | Path.Path | ChildProcessSpawner.ChildProcessSpawner | WorkspaceGuard
  > = Layer.effect(ShadowCheckpoint, makeShadowCheckpointService);
}
