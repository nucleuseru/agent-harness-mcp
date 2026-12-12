import { Effect, FileSystem, Option, Path, String as Str } from "effect";
import { ChildProcessSpawner } from "effect/process";

import { runGitInspect } from "../../git/inspect";
import { ShadowCheckpoint, type ShadowCheckpointService } from "../../git/shadow-checkpoint";
import { saveEvidenceArtifact } from "../../workspace/artifacts";
import { ToolMiddleware } from "../middleware/tool-middleware";
import { mapToolError, ToolExecutionError } from "./read-definitions";
import {
  CodingWorkspaceToolkit,
  type GitInspectParams,
  ReadOnlyWorkspaceToolkit,
  type WorkspaceCheckpointParams,
  type WorkspaceInfoParams,
} from "./workspace-definitions";
import {
  buildLiveWorkspaceSnapshot,
  formatCheckpointList,
  formatTaskPlan,
  type LiveSnapshotDeps,
  loadLiveSnapshotDeps,
  type TaskStoreService,
} from "./workspace-snapshot";

export { CodingWorkspaceToolkit, ReadOnlyWorkspaceToolkit };

const handleCheckpointAction = Effect.fn("McpTools.workspace_checkpoint")(function* (
  deps: {
    readonly fs: FileSystem.FileSystem;
    readonly pathService: Path.Path;
    readonly guard: LiveSnapshotDeps["guard"];
    readonly checkpoints: ShadowCheckpointService;
  },
  params: typeof WorkspaceCheckpointParams.Type,
) {
  const { fs, pathService, guard, checkpoints } = deps;
  const mapErr = mapToolError("workspace_checkpoint");
  if (params.action === "create") {
    const res = yield* checkpoints.create(params.label).pipe(Effect.mapError(mapErr));
    return `Created checkpoint ${res.shortId} (${res.id}): ${res.label}`;
  }
  if (params.action === "list") {
    const entries = yield* checkpoints.list(params.limit).pipe(Effect.mapError(mapErr));
    return entries.length === 0 ? "No checkpoints recorded yet." : formatCheckpointList(entries);
  }
  if (params.action === "diff") {
    const diffText = yield* checkpoints.diff(params.id).pipe(Effect.mapError(mapErr));
    if (params.saveArtifact === undefined || params.saveArtifact === false) {
      return diffText;
    }
    const artifactPath = yield* saveEvidenceArtifact({
      fs,
      pathService,
      guard,
      kind: "diff",
      extension: "patch",
      content: `${diffText}\n`,
      name: typeof params.saveArtifact === "string" ? params.saveArtifact : undefined,
    }).pipe(Effect.mapError(mapErr));
    return `${diffText}\n\nArtifact saved: ${artifactPath}`;
  }
  if (params.id === undefined || Str.trim(params.id).length === 0) {
    return yield* ToolExecutionError.make({
      tool: "workspace_checkpoint",
      message: "workspace_checkpoint restore requires 'id'",
    });
  }
  const restored = yield* checkpoints.restore(params.id).pipe(Effect.mapError(mapErr));
  const restoredShort = Str.slice(0, 8)(restored.restoredId);
  const preRestoreShort = Str.slice(0, 8)(restored.preRestoreId);
  return `Restored workspace to ${restoredShort} (removed ${restored.removedFiles} added file(s); reversible pre-restore checkpoint saved as ${preRestoreShort}).`;
});

const handleWorkspaceMutation = Effect.fn("McpTools.workspace_info.mutate")(function* (
  taskStore: TaskStoreService,
  params: typeof WorkspaceInfoParams.Type,
) {
  const mapErr = mapToolError("workspace_info");
  if (params.action === "task_set") {
    if (params.goal === undefined || params.tasks === undefined) {
      return yield* ToolExecutionError.make({
        tool: "workspace_info",
        message: "workspace_info task_set requires both 'goal' and 'tasks'",
      });
    }
    const plan = yield* taskStore
      .setPlan({ goal: params.goal, scopePaths: params.scopePaths, tasks: params.tasks })
      .pipe(Effect.mapError(mapErr));
    return `Saved .harness/tasks.json:\n${formatTaskPlan(plan)}`;
  }
  if (params.action === "task_update") {
    if (params.id === undefined) {
      return yield* ToolExecutionError.make({
        tool: "workspace_info",
        message: "workspace_info task_update requires 'id'",
      });
    }
    const plan = yield* taskStore
      .updateTask({
        id: params.id,
        status: params.status,
        title: params.title,
        verify: params.verify,
        artifacts: params.artifacts,
      })
      .pipe(Effect.mapError(mapErr));
    return `Updated .harness/tasks.json:\n${formatTaskPlan(plan)}`;
  }
  if (params.entry === undefined) {
    return yield* ToolExecutionError.make({
      tool: "workspace_info",
      message: "workspace_info progress_append requires 'entry'",
    });
  }
  const appended = yield* taskStore
    .appendProgress(params.entry, params.artifacts)
    .pipe(Effect.mapError(mapErr));
  return `Appended to .harness/progress.md:\n${appended}`;
});

const makeGitInspectHandler = (deps: {
  readonly spawner: ChildProcessSpawner.ChildProcessSpawner["Service"];
  readonly pathService: Path.Path;
  readonly snapshotDeps: LiveSnapshotDeps;
  readonly mw: ToolMiddleware["Service"];
}) =>
  deps.mw.text(
    "git_inspect",
    Effect.fn("McpTools.git_inspect")(function* (input: typeof GitInspectParams.Type) {
      return yield* runGitInspect({
        spawner: deps.spawner,
        pathService: deps.pathService,
        guard: deps.snapshotDeps.guard,
        input,
      }).pipe(Effect.mapError(mapToolError("git_inspect")));
    }),
  );

const loadWorkspaceHandlerDeps = Effect.gen(function* () {
  const snapshotDeps = yield* loadLiveSnapshotDeps;
  const fs = yield* FileSystem.FileSystem;
  const pathService = yield* Path.Path;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const mw = yield* ToolMiddleware;
  return { snapshotDeps, fs, pathService, spawner, mw };
});

/** @stability unstable */
export const ReadOnlyWorkspaceToolkitLayer = ReadOnlyWorkspaceToolkit.toLayer(
  Effect.gen(function* () {
    const deps = yield* loadWorkspaceHandlerDeps;
    return ReadOnlyWorkspaceToolkit.of({
      git_inspect: makeGitInspectHandler(deps),
      workspace_info: deps.mw.text("workspace_info", () =>
        buildLiveWorkspaceSnapshot(deps.snapshotDeps),
      ),
    });
  }),
);

/** @stability unstable */
export const CodingWorkspaceToolkitLayer = CodingWorkspaceToolkit.toLayer(
  Effect.gen(function* () {
    const deps = yield* loadWorkspaceHandlerDeps;
    const checkpoints = yield* ShadowCheckpoint;
    return CodingWorkspaceToolkit.of({
      git_inspect: makeGitInspectHandler(deps),
      workspace_checkpoint: deps.mw.text("workspace_checkpoint", (params) =>
        handleCheckpointAction(
          {
            fs: deps.fs,
            pathService: deps.pathService,
            guard: deps.snapshotDeps.guard,
            checkpoints,
          },
          params,
        ),
      ),
      workspace_info: deps.mw.text("workspace_info", (params) =>
        params.action === "snapshot"
          ? buildLiveWorkspaceSnapshot({
              ...deps.snapshotDeps,
              checkpoints: Option.some(checkpoints),
            })
          : handleWorkspaceMutation(deps.snapshotDeps.taskStore, params),
      ),
    });
  }),
);
