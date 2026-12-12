import { Array as Arr, type Context, Effect, type FileSystem, Option, type Path } from "effect";
import type { ChildProcessSpawner } from "effect/process";

import {
  type CheckpointEntry,
  ShadowCheckpoint,
  type ShadowCheckpointService,
} from "../../git/shadow-checkpoint";
import { ProcessManager, type ProcessManagerService } from "../../process/manager";
import { WorkspaceConfig } from "../../workspace/config";
import { WorkspaceGuard } from "../../workspace/confinement";
import { collectWorkspaceSnapshot } from "../../workspace/context";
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
    lines.push(`- [${task.status}] ${task.id}: ${task.title}${verifySuffix}`);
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
    guard,
    taskStore,
    checkpoints,
    processManager,
    extraContextFiles,
    envContext,
  } satisfies LiveSnapshotDeps;
});

/** @stability unstable */
export const buildLiveWorkspaceSnapshot = Effect.fn("WorkspaceInfo.snapshot")(function* (
  deps: LiveSnapshotDeps,
): Effect.fn.Return<string> {
  const { guard, taskStore, checkpoints, processManager, extraContextFiles, envContext } = deps;
  const snapshot = yield* collectWorkspaceSnapshot(guard, extraContextFiles).pipe(
    Effect.provideContext(envContext),
  );
  const plan = yield* taskStore.readPlan;
  const progress = yield* taskStore.readProgressTail();
  const recentCheckpoints = Option.isSome(checkpoints)
    ? yield* checkpoints.value
        .list(5)
        .pipe(Effect.orElseSucceed((): ReadonlyArray<CheckpointEntry> => []))
    : [];
  const processes = Option.isSome(processManager)
    ? yield* processManager.value.list({ includeExited: false })
    : [];

  const sections: Array<string> = [`Workspace: ${guard.rootRealPath}`];
  if (Option.isSome(snapshot.git)) {
    const { branch, dirtyFiles } = snapshot.git.value;
    sections.push(`Git: branch '${branch}' (${dirtyFiles} uncommitted change(s))`);
  }
  if (Option.isSome(snapshot.pkg)) {
    const pkg = snapshot.pkg.value;
    const scripts = pkg.scripts.length > 0 ? Arr.join(pkg.scripts, ", ") : "(none)";
    sections.push(
      `Project: ${pkg.name ?? "package.json"} | ${pkg.packageManager} | scripts: ${scripts}`,
    );
  }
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
  sections.push(
    activeProcesses,
    `Recent checkpoints:\n${formatCheckpointList(recentCheckpoints)}`,
    taskSection,
  );
  if (Option.isSome(progress)) {
    sections.push(`Recent progress (.harness/progress.md):\n${progress.value}`);
  }
  return Arr.join(sections, "\n\n");
});
