import { NodeServices } from "@effect/platform-node";
import { expect, layer } from "@effect/vitest";
import { Effect, FileSystem, Path } from "effect";

import {
  acquireTestApp,
  callTool,
  initializeSession,
  makeConfig,
} from "../helpers/mcp-test-client";

const createWorkspace = Effect.fn("SpillTest.setup")(function* () {
  const fs = yield* FileSystem.FileSystem;
  const pathService = yield* Path.Path;
  const base = yield* fs.makeTempDirectoryScoped({ prefix: "gwh-p25-spill-" });
  const workspaceDir = pathService.join(base, "workspace");
  yield* fs.makeDirectory(workspaceDir, { recursive: true });
  return { fs, pathService, workspaceDir };
});

const extractSpillPath = (text: string, prefix: string): string => {
  const match = new RegExp(`(\\.harness/outputs/${prefix}-[\\w-]+\\.log)`, "u").exec(text);
  expect(match?.[1]).toBeDefined();
  return match?.[1] ?? "";
};

layer(NodeServices.layer, { excludeTestServices: true })(
  "Phase 2.5 spill: lossless bash output and timeout",
  (scopedIt) => {
    scopedIt.effect(
      "spills >50KB bash output losslessly to .harness/outputs and enforces timeout",
      () =>
        Effect.gen(function* () {
          const { fs, pathService, workspaceDir } = yield* createWorkspace();
          const app = yield* acquireTestApp(makeConfig({ cwd: workspaceDir }));
          const { sessionId } = yield* initializeSession({ handler: app.handler });

          const big = yield* callTool({
            handler: app.handler,
            id: 2,
            name: "bash",
            args: {
              command:
                "node -e \"console.log('BASH_HEAD'); console.log('m'.repeat(30000) + 'MIDDLE_NEEDLE' + 'n'.repeat(35000)); console.log('BASH_TAIL');\"",
            },
            sessionId,
          });
          expect(big.isError).toBe(false);
          const text = big.content[0]?.text ?? "";
          expect(text).toContain("BASH_HEAD");
          expect(text).toContain("BASH_TAIL");
          expect(text).not.toContain("pi-bash");
          const spillPath = extractSpillPath(text, "bash");
          const fullSpill = yield* fs.readFileString(pathService.join(workspaceDir, spillPath));
          expect(fullSpill).toContain("MIDDLE_NEEDLE");
          expect(fullSpill.length).toBeGreaterThan(60_000);

          const timedOut = yield* callTool({
            handler: app.handler,
            id: 3,
            name: "bash",
            args: { command: 'node -e "setTimeout(() => {}, 5000)"', timeout: 1 },
            sessionId,
          });
          expect(timedOut.isError).toBe(true);
          expect(timedOut.content[0]?.text).toContain("timed out");
        }),
    );
  },
);
