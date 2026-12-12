import { Array as Arr, type Context, Effect, FileSystem, Option, Path } from "effect";
import type { ChildProcessSpawner } from "effect/process";

import {
  type CheckpointEntry,
  ShadowCheckpoint,
  type ShadowCheckpointService,
} from "../../git/shadow-checkpoint";
import { ProcessManager, type ProcessManagerService } from "../../process/manager";
import { type ArtifactSummary, listEvidenceArtifacts } from "../../workspace/artifacts";
import { WorkspaceConfig } from "../../workspace/config";
import { WorkspaceGuard } from "../../workspace/confinement";
import { collectWorkspaceSnapshot, type WorkspaceSnapshot } from "../../workspace/context";
import { type TaskPlan, TaskStore, type TaskStoreService } from "../../workspace/tasks";

export type { TaskPlan, TaskStoreService };

/** @stability unstable */
export type SnapshotEnvContext = Context.Context<
  FileSystem.FileSystem | Path.Path | ChildProcessSpawner.ChildProcessSpawner
>;

/** @stability unstable */
export type SnapshotBaseServices =
  | WorkspaceGuard
  | WorkspaceConfig
  | FileSystem.FileSystem
  | Path.Path
  | ChildProcessSpawner.ChildProcessSpawner;

/** @stability unstable */
export interface LiveSnapshotDeps {
  readonly fs: FileSystem.FileSystem;
  readonly pathService: Path.Path;
  readonly guard: WorkspaceGuard["Service"];
  readonly taskStore: TaskStoreService;
  readonly checkpoints: Option.Option<ShadowCheckpointService>;
  readonly processManager: Option.Option<ProcessManagerService>;
  readonly extraContextFiles: ReadonlyArray<string>;
  readonly envContext: SnapshotEnvContext;
}

export const formatTaskPlan = (plan: TaskPlan): string => {
  const lines: Array<string> = [`Goal: ${plan.goal}`];
  if (plan.scopePaths !== undefined && plan.scopePaths.length > 0) {
    lines.push(`Scope: ${Arr.join(plan.scopePaths, ", ")}`);
  }
  for (const task of plan.tasks) {
    const verifySuffix = task.verify === undefined ? "" : ` (verify: ${task.verify})`;
    const artifactSuffix =
      task.artifacts === undefined || task.artifacts.length === 0
        ? ""
        : ` [artifacts: ${Arr.join(task.artifacts, ", ")}]`;
    lines.push(`- [${task.status}] ${task.id}: ${task.title}${verifySuffix}${artifactSuffix}`);
  }
  return Arr.join(lines, "\n");
};

export const formatCheckpointList = (entries: ReadonlyArray<CheckpointEntry>): string =>
  entries.length === 0
    ? "(none)"
    : Arr.join(
        Arr.map(entries, (c) => `- ${c.shortId} (${c.timestamp}) ${c.label}`),
        "\n",
      );

/** @stability unstable */
export const loadLiveSnapshotDeps = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const pathService = yield* Path.Path;
  const guard = yield* WorkspaceGuard;
  const taskStore = yield* TaskStore;
  const checkpoints = yield* Effect.serviceOption(ShadowCheckpoint);
  const processManager = yield* Effect.serviceOption(ProcessManager);
  const maybeConfig = yield* Effect.serviceOption(WorkspaceConfig);
  const extraContextFiles = Option.isSome(maybeConfig) ? maybeConfig.value.contextExtraFiles : [];
  const envContext = yield* Effect.context<
    FileSystem.FileSystem | Path.Path | ChildProcessSpawner.ChildProcessSpawner
  >();
  return {
    fs,
    pathService,
    guard,
    taskStore,
    checkpoints,
    processManager,
    extraContextFiles,
    envContext,
  } satisfies LiveSnapshotDeps;
});

const formatWorkspaceHeader = (
  rootRealPath: string,
  snapshot: WorkspaceSnapshot,
): ReadonlyArray<string> => {
  const header: Array<string> = [`Workspace: ${rootRealPath}`];
  if (Option.isSome(snapshot.git)) {
    header.push(
      `Git: branch '${snapshot.git.value.branch}' (${snapshot.git.value.dirtyFiles} uncommitted change(s))`,
    );
  }
  if (Option.isSome(snapshot.pkg)) {
    const pkg = snapshot.pkg.value;
    const scripts = pkg.scripts.length > 0 ? Arr.join(pkg.scripts, ", ") : "(none)";
    header.push(
      `Project: ${pkg.name ?? "package.json"} | ${pkg.packageManager} | scripts: ${scripts}`,
    );
  }
  return header;
};

const formatSnapshotSections = (params: {
  readonly rootRealPath: string;
  readonly snapshot: WorkspaceSnapshot;
  readonly plan: Option.Option<TaskPlan>;
  readonly progress: Option.Option<string>;
  readonly artifacts: ReadonlyArray<ArtifactSummary>;
  readonly recentCheckpoints: ReadonlyArray<CheckpointEntry>;
  readonly processes: ReadonlyArray<{
    readonly id: string;
    readonly pid: number | undefined;
    readonly command: string;
  }>;
}): string => {
  const { rootRealPath, snapshot, plan, progress, artifacts, recentCheckpoints, processes } =
    params;
  const activeProcesses =
    processes.length > 0
      ? `Active processes:\n${Arr.join(
          Arr.map(processes, (p) => `- ${p.id} (pid ${p.pid}): ${p.command}`),
          "\n",
        )}`
      : "Active processes: (none)";
  const taskSection = Option.isSome(plan)
    ? `Tasks (.harness/tasks.json):\n${formatTaskPlan(plan.value)}`
    : "Tasks: (none)";
  const sections: Array<string> = [
    ...formatWorkspaceHeader(rootRealPath, snapshot),
    activeProcesses,
    `Recent checkpoints:\n${formatCheckpointList(recentCheckpoints)}`,
    taskSection,
  ];
  if (artifacts.length > 0) {
    sections.push(
      `Recent artifacts (.harness/artifacts/):\n${Arr.join(
        Arr.map(artifacts, (item) => `- ${item.relativePath} (${item.sizeBytes} bytes)`),
        "\n",
      )}`,
    );
  }
  if (Option.isSome(progress)) {
    sections.push(`Recent progress (.harness/progress.md):\n${progress.value}`);
  }
  return Arr.join(sections, "\n\n");
};

/** @stability unstable */
export const buildLiveWorkspaceSnapshot = Effect.fn("WorkspaceInfo.snapshot")(function* (
  deps: LiveSnapshotDeps,
): Effect.fn.Return<string> {
  const {
    fs,
    pathService,
    guard,
    taskStore,
    checkpoints,
    processManager,
    extraContextFiles,
    envContext,
  } = deps;
  const snapshot = yield* collectWorkspaceSnapshot(guard, extraContextFiles).pipe(
    Effect.provideContext(envContext),
  );
  const plan = yield* taskStore.readPlan;
  const progress = yield* taskStore.readProgressTail();
  const artifacts = yield* listEvidenceArtifacts({ fs, pathService, guard, limit: 8 }).pipe(
    Effect.orElseSucceed((): ReadonlyArray<ArtifactSummary> => []),
  );
  const recentCheckpoints = Option.isSome(checkpoints)
    ? yield* checkpoints.value
        .list(5)
        .pipe(Effect.orElseSucceed((): ReadonlyArray<CheckpointEntry> => []))
    : [];
  const processes = Option.isSome(processManager)
    ? yield* processManager.value.list({ includeExited: false })
    : [];
  return formatSnapshotSections({
    rootRealPath: guard.rootRealPath,
    snapshot,
    plan,
    progress,
    artifacts,
    recentCheckpoints,
    processes,
  });
});
