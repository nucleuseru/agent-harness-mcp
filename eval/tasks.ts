import { Array as Arr } from "effect";

import { coreEvalTasks, type EvalTask } from "./tasks-core";
import { extraEvalTasks } from "./tasks-extra";

export type { EvalTask };

/** @stability unstable */
export const ALL_EVAL_TASKS: ReadonlyArray<EvalTask> = [...coreEvalTasks, ...extraEvalTasks];

/** @stability unstable */
export const selectEvalTasks = (ids?: ReadonlyArray<string>): ReadonlyArray<EvalTask> => {
  if (ids === undefined || ids.length === 0) {
    return ALL_EVAL_TASKS;
  }
  const wanted = new Set(ids);
  return Arr.filter(ALL_EVAL_TASKS, (task) => wanted.has(task.id));
};
