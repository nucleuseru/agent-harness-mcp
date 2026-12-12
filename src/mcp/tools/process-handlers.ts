import { Effect } from "effect";

import {
  formatListResult,
  formatReadResult,
  formatStartResult,
  formatStopResult,
  formatWriteResult,
} from "../../process/format";
import { ProcessManager } from "../../process/manager";
import { ToolMiddleware } from "../middleware/tool-middleware";
import {
  type ProcessListParams,
  type ProcessReadParams,
  type ProcessStartParams,
  type ProcessStopParams,
  ProcessToolkit,
  type ProcessWriteParams,
} from "./process-definitions";
import { ToolExecutionError } from "./read-definitions";

export { ProcessToolkit };

const mapProcessError =
  (tool: string) =>
  (error: { readonly message: string }): ToolExecutionError =>
    ToolExecutionError.make({ tool, message: error.message });

interface ProcessHandlerDeps {
  readonly manager: ProcessManager["Service"];
  readonly middleware: ToolMiddleware["Service"];
}

const makeLifecycleHandlers = ({ manager, middleware: mw }: ProcessHandlerDeps) => ({
  process_start: mw.text(
    "process_start",
    Effect.fn("McpTools.process_start")(function* (input: typeof ProcessStartParams.Type) {
      const result = yield* manager
        .start(input)
        .pipe(Effect.mapError(mapProcessError("process_start")));
      return formatStartResult(result);
    }),
  ),
  process_list: mw.text(
    "process_list",
    Effect.fn("McpTools.process_list")(function* (input: typeof ProcessListParams.Type) {
      const processes = yield* manager.list(input);
      return formatListResult(processes);
    }),
  ),
  process_stop: mw.text(
    "process_stop",
    Effect.fn("McpTools.process_stop")(function* (input: typeof ProcessStopParams.Type) {
      const result = yield* manager
        .stop(input)
        .pipe(Effect.mapError(mapProcessError("process_stop")));
      return formatStopResult(result);
    }),
  ),
});

const makeIoHandlers = ({ manager, middleware: mw }: ProcessHandlerDeps) => ({
  process_read: mw.text(
    "process_read",
    Effect.fn("McpTools.process_read")(function* (input: typeof ProcessReadParams.Type) {
      const result = yield* manager
        .read(input)
        .pipe(Effect.mapError(mapProcessError("process_read")));
      return formatReadResult(result);
    }),
  ),
  process_write: mw.text(
    "process_write",
    Effect.fn("McpTools.process_write")(function* (input: typeof ProcessWriteParams.Type) {
      const result = yield* manager
        .write(input)
        .pipe(Effect.mapError(mapProcessError("process_write")));
      return formatWriteResult(result);
    }),
  ),
});

/** @stability unstable */
export const makeProcessHandlers = (params: ProcessHandlerDeps) => ({
  ...makeLifecycleHandlers(params),
  ...makeIoHandlers(params),
});

/** @stability unstable */
export const ProcessToolkitLayer = ProcessToolkit.toLayer(
  Effect.gen(function* () {
    const processManager = yield* ProcessManager;
    const middleware = yield* ToolMiddleware;
    return ProcessToolkit.of(makeProcessHandlers({ manager: processManager, middleware }));
  }),
);
