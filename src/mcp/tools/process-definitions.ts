import { Schema } from "effect";
import { Tool, Toolkit } from "effect/ai";

import { ToolExecutionError } from "./read-definitions";

export const ProcessStartParams = Schema.Struct({
  command: Schema.String.annotate({
    description:
      "Shell command to run in the background (e.g. dev server, watcher, or interactive CLI)",
  }),
  cwd: Schema.optional(
    Schema.String.annotate({
      description:
        "Optional working directory relative to workspace root (defaults to workspace root)",
    }),
  ),
  env: Schema.optional(
    Schema.Record(Schema.String, Schema.String).annotate({
      description: "Optional environment variable overrides merged with the current environment",
    }),
  ),
  waitMs: Schema.optional(
    Schema.Number.annotate({
      description:
        "Initial settle window in milliseconds when readyPattern is not set (default 1000, max 30000)",
    }),
  ),
  readyPattern: Schema.optional(
    Schema.String.annotate({
      description:
        "Optional regex string to wait for in stdout/stderr before returning (e.g. 'Listening on')",
    }),
  ),
  readyTimeoutMs: Schema.optional(
    Schema.Number.annotate({
      description:
        "Maximum time in milliseconds to wait for readyPattern (default 15000, max 30000)",
    }),
  ),
});

export const ProcessReadParams = Schema.Struct({
  id: Schema.String.annotate({
    description: "Managed process ID returned by process_start (e.g. 'proc_1')",
  }),
  cursor: Schema.optional(
    Schema.Number.annotate({
      description: "Line offset cursor returned by a previous call to read only new output",
    }),
  ),
  tailLines: Schema.optional(
    Schema.Number.annotate({
      description: "Optional limit to return only the last N lines of the selected range",
    }),
  ),
  waitMs: Schema.optional(
    Schema.Number.annotate({
      description: "Optional poll window in milliseconds to wait for new output before returning",
    }),
  ),
});

export const ProcessWriteParams = Schema.Struct({
  id: Schema.String.annotate({
    description: "Managed process ID returned by process_start",
  }),
  input: Schema.String.annotate({
    description: "Text to write to the process stdin",
  }),
  appendNewline: Schema.optional(
    Schema.Boolean.annotate({
      description: "Append a trailing newline to input (defaults to true)",
    }),
  ),
  closeStdin: Schema.optional(
    Schema.Boolean.annotate({
      description: "Close process stdin (send EOF) after writing input (defaults to false)",
    }),
  ),
  waitMs: Schema.optional(
    Schema.Number.annotate({
      description:
        "Milliseconds to wait for output produced after writing (default 500, max 30000)",
    }),
  ),
});

export const ProcessListParams = Schema.Struct({
  includeExited: Schema.optional(
    Schema.Boolean.annotate({
      description: "Include exited processes in the listing (defaults to true)",
    }),
  ),
});

export const ProcessStopParams = Schema.Struct({
  id: Schema.String.annotate({
    description: "Managed process ID to terminate",
  }),
  signal: Schema.optional(
    Schema.Literals(["SIGTERM", "SIGINT", "SIGKILL"]).annotate({
      description: "Signal to send to the process group (defaults to SIGTERM)",
    }),
  ),
  forceAfterMs: Schema.optional(
    Schema.Number.annotate({
      description: "Grace period in milliseconds before escalating to SIGKILL (default 3000)",
    }),
  ),
});

/** @stability unstable */
export const ProcessStartTool = Tool.make("process_start", {
  description:
    "Start a persistent background or interactive process (dev server, watcher, REPL) inside the workspace. Returns process ID, status, cursor, and initial output.",
  parameters: ProcessStartParams,
  success: Schema.String,
  failure: ToolExecutionError,
})
  .annotate(Tool.Destructive, true)
  .annotate(Tool.OpenWorld, true);

/** @stability unstable */
export const ProcessReadTool = Tool.make("process_read", {
  description:
    "Read incremental or trailing stdout/stderr output from a managed background process using its cursor.",
  parameters: ProcessReadParams,
  success: Schema.String,
  failure: ToolExecutionError,
}).annotate(Tool.Readonly, true);

/** @stability unstable */
export const ProcessWriteTool = Tool.make("process_write", {
  description:
    "Write input to the stdin of a running managed process and return any immediate output produced.",
  parameters: ProcessWriteParams,
  success: Schema.String,
  failure: ToolExecutionError,
})
  .annotate(Tool.Destructive, true)
  .annotate(Tool.OpenWorld, true);

/** @stability unstable */
export const ProcessListTool = Tool.make("process_list", {
  description: "List managed background processes with status, PID, uptime, cwd, and command.",
  parameters: ProcessListParams,
  success: Schema.String,
  failure: ToolExecutionError,
})
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Idempotent, true);

/** @stability unstable */
export const ProcessStopTool = Tool.make("process_stop", {
  description:
    "Terminate a managed background process group cleanly (with optional SIGKILL escalation) and return trailing output.",
  parameters: ProcessStopParams,
  success: Schema.String,
  failure: ToolExecutionError,
})
  .annotate(Tool.Destructive, true)
  .annotate(Tool.Idempotent, true);

/** @stability unstable */
export const ProcessToolkit = Toolkit.make(
  ProcessStartTool,
  ProcessReadTool,
  ProcessWriteTool,
  ProcessListTool,
  ProcessStopTool,
);
