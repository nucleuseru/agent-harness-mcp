import { Array as Arr, Effect, FileSystem, Path, Schema } from "effect";

import { formatUnknownError } from "../src/shared/errors";
import { createEvalSession, writeWorkspaceFile } from "./harness-client";
import {
  aggregateSuiteMetrics,
  EvalError,
  type EvalSuiteSummary,
  type EvalTaskResult,
  scoreTaskFromTraces,
} from "./metrics";
import { type EvalTask, selectEvalTasks } from "./tasks";

const ConfigJson = Schema.fromJsonString(Schema.Unknown);

const writeEvalConfig = Effect.fnUntraced(function* (dir: string, taskAnchorEnabled: boolean) {
  const encoded = yield* Schema.encodeEffect(ConfigJson)({
    taskAnchor: { enabled: taskAnchorEnabled, cadence: 2 },
    lsp: { enabled: true, oxlint: false, postEditTimeoutMs: 1500 },
  }).pipe(Effect.mapError((error) => EvalError.make({ message: formatUnknownError(error) })));
  yield* writeWorkspaceFile(dir, ".harness/config.json", `${encoded}\n`);
});

/** @stability unstable */
export const runEvalTask = Effect.fn("EvalRunner.runTask")(function* (params: {
  readonly task: EvalTask;
  readonly taskAnchorEnabled: boolean;
}): Effect.fn.Return<EvalTaskResult, EvalError, FileSystem.FileSystem | Path.Path> {
  const fs = yield* FileSystem.FileSystem;
  const pathService = yield* Path.Path;
  return yield* Effect.scoped(
    Effect.gen(function* () {
      const dir = yield* fs
        .makeTempDirectoryScoped({ prefix: `gwh-eval-${params.task.id}-` })
        .pipe(Effect.mapError((error) => EvalError.make({ message: formatUnknownError(error) })));
      yield* writeEvalConfig(dir, params.taskAnchorEnabled);
      yield* params.task.setup(dir);

      const passed = yield* Effect.gen(function* () {
        const session = yield* createEvalSession({ dir });
        return yield* params.task.run(session);
      }).pipe(Effect.orElseSucceed(() => false));

      return yield* scoreTaskFromTraces({
        fs,
        pathService,
        workspaceDir: dir,
        taskId: params.task.id,
        category: params.task.category,
        passed,
        expectMutating: params.task.expectMutating,
      });
    }),
  );
});

/** @stability unstable */
export const runEvalSuite = Effect.fn("EvalRunner.runSuite")(function* (options?: {
  readonly taskIds?: ReadonlyArray<string> | undefined;
  readonly taskAnchorEnabled?: boolean | undefined;
}): Effect.fn.Return<EvalSuiteSummary, EvalError, FileSystem.FileSystem | Path.Path> {
  const taskAnchorEnabled = options?.taskAnchorEnabled ?? true;
  const tasks = selectEvalTasks(options?.taskIds);
  const results = yield* Effect.forEach(tasks, (task) => runEvalTask({ task, taskAnchorEnabled }), {
    concurrency: 1,
  });
  return aggregateSuiteMetrics({ taskAnchorEnabled, results });
});

/** @stability unstable */
export const formatSuiteSummary = (summary: EvalSuiteSummary): string =>
  Arr.join(
    [
      `tasks=${summary.taskCount}`,
      `passRate=${(summary.testPassRate * 100).toFixed(1)}%`,
      `calls/solve=${summary.toolCallsPerSolve.toFixed(2)}`,
      `retryRate=${(summary.retryRate * 100).toFixed(1)}%`,
      `totalBytes=${summary.totalMcpBytes}`,
      `scopeCreep=${(summary.scopeCreepRate * 100).toFixed(1)}%`,
      `unverifiedStop=${(summary.unverifiedStopRate * 100).toFixed(1)}%`,
    ],
    " | ",
  );
