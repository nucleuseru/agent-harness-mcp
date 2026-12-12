import { Effect } from "effect";

import {
  formatListResult,
  formatReadResult,
  formatStartResult,
  formatStopResult,
  formatWriteResult,
} from "../../process/format";
import { ProcessManager } from "../../process/manager";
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

export const makeProcessHandlers = (manager: ProcessManager["Service"]) => ({
  process_start: Effect.fn("McpTools.process_start")(function* (
    params: typeof ProcessStartParams.Type,
  ) {
    const result = yield* manager
      .start(params)
      .pipe(Effect.mapError(mapProcessError("process_start")));
    return formatStartResult(result);
  }),
  process_read: Effect.fn("McpTools.process_read")(function* (
    params: typeof ProcessReadParams.Type,
  ) {
    const result = yield* manager
      .read(params)
      .pipe(Effect.mapError(mapProcessError("process_read")));
    return formatReadResult(result);
  }),
  process_write: Effect.fn("McpTools.process_write")(function* (
    params: typeof ProcessWriteParams.Type,
  ) {
    const result = yield* manager
      .write(params)
      .pipe(Effect.mapError(mapProcessError("process_write")));
    return formatWriteResult(result);
  }),
  process_list: Effect.fn("McpTools.process_list")(function* (
    params: typeof ProcessListParams.Type,
  ) {
    const processes = yield* manager.list(params);
    return formatListResult(processes);
  }),
  process_stop: Effect.fn("McpTools.process_stop")(function* (
    params: typeof ProcessStopParams.Type,
  ) {
    const result = yield* manager
      .stop(params)
      .pipe(Effect.mapError(mapProcessError("process_stop")));
    return formatStopResult(result);
  }),
});

/** @stability unstable */
export const ProcessToolkitLayer = ProcessToolkit.toLayer(
  Effect.gen(function* () {
    const processManager = yield* ProcessManager;
    return ProcessToolkit.of(makeProcessHandlers(processManager));
  }),
);
