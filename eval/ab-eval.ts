import { Array as Arr, Effect, type FileSystem, type Path } from "effect";

import type { EvalError, EvalSuiteSummary } from "./metrics";
import { runEvalSuite } from "./runner";

export interface AbEvalReport {
  readonly withAnchor: EvalSuiteSummary;
  readonly withoutAnchor: EvalSuiteSummary;
  readonly deltaMcpBytes: number;
  readonly deltaPassRate: number;
  readonly deltaRetryRate: number;
}

/** @stability unstable */
export const runTaskAnchorAbEval = Effect.fn("EvalAb.run")(function* (options?: {
  readonly taskIds?: ReadonlyArray<string> | undefined;
}): Effect.fn.Return<AbEvalReport, EvalError, FileSystem.FileSystem | Path.Path> {
  const withAnchor = yield* runEvalSuite({
    taskIds: options?.taskIds,
    taskAnchorEnabled: true,
  });
  const withoutAnchor = yield* runEvalSuite({
    taskIds: options?.taskIds,
    taskAnchorEnabled: false,
  });
  return {
    withAnchor,
    withoutAnchor,
    deltaMcpBytes: withAnchor.totalMcpBytes - withoutAnchor.totalMcpBytes,
    deltaPassRate: withAnchor.testPassRate - withoutAnchor.testPassRate,
    deltaRetryRate: withAnchor.retryRate - withoutAnchor.retryRate,
  };
});

const formatPct = (v: number): string => `${(v * 100).toFixed(1)}%`;

/** @stability unstable */
export const formatAbReportMarkdown = (report: AbEvalReport): string => {
  const { withAnchor: a, withoutAnchor: b } = report;
  const rows = [
    "| Variant | Tasks | Pass Rate | Calls/Solve | Retry Rate | Total MCP Bytes | Scope Creep | Unverified Stop |",
    "| :--- | :---: | :---: | :---: | :---: | :---: | :---: | :---: |",
    `| taskAnchor=on | ${a.taskCount} | ${formatPct(a.testPassRate)} | ${a.toolCallsPerSolve.toFixed(2)} | ${formatPct(a.retryRate)} | ${a.totalMcpBytes} | ${formatPct(a.scopeCreepRate)} | ${formatPct(a.unverifiedStopRate)} |`,
    `| taskAnchor=off | ${b.taskCount} | ${formatPct(b.testPassRate)} | ${b.toolCallsPerSolve.toFixed(2)} | ${formatPct(b.retryRate)} | ${b.totalMcpBytes} | ${formatPct(b.scopeCreepRate)} | ${formatPct(b.unverifiedStopRate)} |`,
    "",
    `Delta (on - off): passRate=${formatPct(report.deltaPassRate)}, retryRate=${formatPct(report.deltaRetryRate)}, mcpBytes=${report.deltaMcpBytes}`,
  ];
  return Arr.join(rows, "\n");
};
