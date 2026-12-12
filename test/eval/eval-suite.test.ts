import { NodeServices } from "@effect/platform-node";
import { expect, layer } from "@effect/vitest";
import { Array as Arr, Effect } from "effect";

import { formatAbReportMarkdown, runTaskAnchorAbEval } from "../../eval/ab-eval";
import { formatSuiteSummary, runEvalSuite } from "../../eval/runner";
import { ALL_EVAL_TASKS } from "../../eval/tasks";

layer(NodeServices.layer, { excludeTestServices: true })(
  "Phase 5: empirical local eval suite",
  (it) => {
    it.effect(
      "runs all 12 benchmark tasks and scores 6 metrics from .harness/traces",
      () =>
        Effect.gen(function* () {
          expect(ALL_EVAL_TASKS.length).toBeGreaterThanOrEqual(10);
          const summary = yield* runEvalSuite({ taskAnchorEnabled: true });
          expect(summary.taskCount).toBe(12);
          expect(Arr.filter(summary.results, (r) => !r.passed)).toEqual([]);
          expect(summary.testPassRate).toBe(1);
          expect(summary.toolCallsPerSolve).toBeGreaterThan(0);
          expect(summary.totalMcpBytes).toBeGreaterThan(0);
          expect(summary.scopeCreepRate).toBe(0);
          expect(summary.unverifiedStopRate).toBe(0);
          expect(formatSuiteSummary(summary)).toContain("passRate=100.0%");
        }),
      30_000,
    );

    it.effect(
      "runs taskAnchor A/B comparison across scoped and anchoring tasks",
      () =>
        Effect.gen(function* () {
          const report = yield* runTaskAnchorAbEval({
            taskIds: ["scoped-feature-artifacts", "task-anchor-drift-guard"],
          });
          expect(report.withAnchor.testPassRate).toBe(1);
          expect(report.withoutAnchor.testPassRate).toBe(1);
          expect(report.deltaMcpBytes).toBeGreaterThanOrEqual(0);
          const md = formatAbReportMarkdown(report);
          expect(md).toContain("taskAnchor=on");
          expect(md).toContain("taskAnchor=off");
        }),
      30_000,
    );
  },
);
