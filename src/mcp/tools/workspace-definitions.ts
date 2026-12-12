import { Schema } from "effect";
import { Tool, Toolkit } from "effect/ai";

import { TaskItemSchema, TaskStatusSchema } from "../../workspace/tasks";
import { ToolExecutionError } from "./read-definitions";

export const GitInspectParams = Schema.Struct({
  action: Schema.Literals(["status", "diff", "log"]).annotate({
    description: "Git inspection operation to run: status, diff, or log",
  }),
  path: Schema.optional(
    Schema.String.annotate({
      description: "Optional workspace-relative file or directory path to scope the query",
    }),
  ),
  ref: Schema.optional(
    Schema.String.annotate({
      description: "Optional git ref/commit/range for diff or log (e.g. HEAD~1)",
    }),
  ),
  staged: Schema.optional(
    Schema.Boolean.annotate({
      description: "When action='diff', inspect staged changes (--cached)",
    }),
  ),
  stat: Schema.optional(
    Schema.Boolean.annotate({
      description: "When action='diff', show diffstat summary (--stat)",
    }),
  ),
  limit: Schema.optional(
    Schema.Number.annotate({
      description: "When action='log', maximum number of commits to show (default 20, max 100)",
    }),
  ),
});

export const WorkspaceCheckpointParams = Schema.Struct({
  action: Schema.Literals(["create", "list", "diff", "restore"]).annotate({
    description:
      "Shadow Git checkpoint operation: create snapshot, list snapshots, diff against a snapshot, or restore (reversibly)",
  }),
  label: Schema.optional(
    Schema.String.annotate({
      description: "Optional human-readable label when action='create'",
    }),
  ),
  id: Schema.optional(
    Schema.String.annotate({
      description:
        "Checkpoint commit id (required for action='restore'; optional for action='diff')",
    }),
  ),
  limit: Schema.optional(
    Schema.Number.annotate({
      description: "Maximum checkpoints to return when action='list' (default 20)",
    }),
  ),
  saveArtifact: Schema.optional(
    Schema.Union([Schema.Boolean, Schema.String]).annotate({
      description:
        "When action='diff', save the diff under .harness/artifacts/ (pass true or a custom name)",
    }),
  ),
});

export const ReadOnlyWorkspaceInfoParams = Schema.Struct({
  action: Schema.Literals(["snapshot"]).annotate({
    description: "Return live git status, scripts, active processes, recent checkpoints, and tasks",
  }),
});

export const WorkspaceInfoParams = Schema.Struct({
  action: Schema.Literals(["snapshot", "task_set", "task_update", "progress_append"]).annotate({
    description:
      "Workspace info and task store action: snapshot (live status), task_set (replace .harness/tasks.json), task_update (update one task), or progress_append (append to .harness/progress.md)",
  }),
  goal: Schema.optional(
    Schema.String.annotate({
      description: "Overall goal when action='task_set'",
    }),
  ),
  scopePaths: Schema.optional(
    Schema.Array(Schema.String).annotate({
      description: "Optional workspace-relative path prefixes defining expected edit scope",
    }),
  ),
  tasks: Schema.optional(
    Schema.Array(TaskItemSchema).annotate({
      description: "Structured task items when action='task_set'",
    }),
  ),
  id: Schema.optional(
    Schema.String.annotate({
      description: "Task id to update when action='task_update'",
    }),
  ),
  status: Schema.optional(
    TaskStatusSchema.annotate({
      description: "New status when action='task_update'",
    }),
  ),
  title: Schema.optional(
    Schema.String.annotate({
      description: "Optional updated title when action='task_update'",
    }),
  ),
  verify: Schema.optional(
    Schema.String.annotate({
      description: "Optional verification command/note when action='task_update'",
    }),
  ),
  entry: Schema.optional(
    Schema.String.annotate({
      description:
        "Session handoff note to append to .harness/progress.md when action='progress_append'",
    }),
  ),
  artifacts: Schema.optional(
    Schema.Array(Schema.String).annotate({
      description:
        "Relative .harness/artifacts/... evidence paths to link on task_update or progress_append",
    }),
  ),
});

/** @stability unstable */
export const GitInspectTool = Tool.make("git_inspect", {
  description:
    "Inspect workspace git status, diff, or commit log safely without shell escaping issues.",
  parameters: GitInspectParams,
  success: Schema.String,
  failure: ToolExecutionError,
})
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Idempotent, true);

/** @stability unstable */
export const WorkspaceCheckpointTool = Tool.make("workspace_checkpoint", {
  description:
    "Create, list, diff, or reversibly restore isolated Shadow Git checkpoints without modifying the workspace .git repository.",
  parameters: WorkspaceCheckpointParams,
  success: Schema.String,
  failure: ToolExecutionError,
}).annotate(Tool.Destructive, true);

/** @stability unstable */
export const ReadOnlyWorkspaceInfoTool = Tool.make("workspace_info", {
  description:
    "Inspect live workspace context: git status/branch, scripts, recent checkpoints, pending .harness/tasks.json items, and .harness/progress.md tail.",
  parameters: ReadOnlyWorkspaceInfoParams,
  success: Schema.String,
  failure: ToolExecutionError,
})
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Idempotent, true);

/** @stability unstable */
export const WorkspaceInfoTool = Tool.make("workspace_info", {
  description:
    "Inspect live workspace context (snapshot) or manage durable .harness/tasks.json plans (task_set, task_update) and .harness/progress.md handoff notes (progress_append).",
  parameters: WorkspaceInfoParams,
  success: Schema.String,
  failure: ToolExecutionError,
});

/** @stability unstable */
export const ReadOnlyWorkspaceToolkit = Toolkit.make(GitInspectTool, ReadOnlyWorkspaceInfoTool);

/** @stability unstable */
export const CodingWorkspaceToolkit = Toolkit.make(
  GitInspectTool,
  WorkspaceCheckpointTool,
  WorkspaceInfoTool,
);
