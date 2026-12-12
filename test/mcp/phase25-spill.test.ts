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

layer(NodeServices.layer, { excludeTestServices: true })(
  "Phase 2.5 spill: verify ANSI strip, ordering, and >12KB spill",
  (scopedIt) => {
    scopedIt.effect("strips ANSI, preserves order, and spills >12KB failing verify output", () =>
      Effect.gen(function* () {
        const { fs, pathService, workspaceDir } = yield* createWorkspace();
        const app = yield* acquireTestApp(makeConfig({ cwd: workspaceDir }));
        const { sessionId } = yield* initializeSession({ handler: app.handler });

        const res = yield* callTool({
          handler: app.handler,
          id: 2,
          name: "verify",
          args: {
            commands: [
              {
                name: "build",
                command: "node -e \"require('node:fs').writeFileSync('step.txt', 'built')\"",
              },
              {
                name: "lint",
                command:
                  "node -e \"const fs=require('node:fs'); if (!fs.existsSync('step.txt')) process.exit(9); console.error('\\x1b[31mVERIFY_HEAD\\x1b[0m'); console.error('x'.repeat(8000) + 'VERIFY_MID' + 'y'.repeat(8000)); console.error('VERIFY_TAIL'); process.exit(1);\"",
              },
            ],
          },
          sessionId,
        });
        expect(res.isError).toBe(false);
        const report = res.content[0]?.text ?? "";
        expect(report).toContain("[PASS] build");
        expect(report).toContain("VERIFY_HEAD");
        expect(report).toContain("VERIFY_TAIL");
        expect(report).not.toContain("\u001B[");
        const spillPath = extractSpillPath(report, "verify");
        const fullSpill = yield* fs.readFileString(pathService.join(workspaceDir, spillPath));
        expect(fullSpill).toContain("VERIFY_MID");
      }),
    );
  },
);

layer(NodeServices.layer, { excludeTestServices: true })(
  "Phase 2.5 spill: process_read output spill",
  (scopedIt) => {
    scopedIt.effect("spills large process_read output to .harness/outputs", () =>
      Effect.gen(function* () {
        const { workspaceDir } = yield* createWorkspace();
        const app = yield* acquireTestApp(makeConfig({ cwd: workspaceDir }));
        const { sessionId } = yield* initializeSession({ handler: app.handler });

        yield* callTool({
          handler: app.handler,
          id: 2,
          name: "process_start",
          args: {
            command:
              "node -e \"console.log('PROC_HEAD'); for (let i = 0; i < 400; i++) console.log('line-' + i + '-' + 'p'.repeat(60)); console.log('PROC_TAIL');\"",
            readyPattern: "PROC_TAIL",
            readyTimeoutMs: 5000,
          },
          sessionId,
        });
        const readRes = yield* callTool({
          handler: app.handler,
          id: 3,
          name: "process_read",
          args: { id: "proc_1", cursor: 0 },
          sessionId,
        });
        expect(readRes.isError).toBe(false);
        const text = readRes.content[0]?.text ?? "";
        expect(text).toContain("Output truncated");
        expect(text).toContain(".harness/outputs/process_read-");
      }),
    );
  },
);
