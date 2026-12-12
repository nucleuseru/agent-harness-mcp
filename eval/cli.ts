import { NodeRuntime, NodeServices } from "@effect/platform-node";
import { Effect } from "effect";

import { formatAbReportMarkdown, runTaskAnchorAbEval } from "./ab-eval";

const program = Effect.gen(function* () {
  const report = yield* runTaskAnchorAbEval();
  yield* Effect.sync(() => {
    process.stdout.write(`${formatAbReportMarkdown(report)}\n`);
  });
});

program.pipe(Effect.provide(NodeServices.layer), NodeRuntime.runMain);
