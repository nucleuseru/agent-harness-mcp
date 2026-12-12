import { NodeServices } from "@effect/platform-node";
import { expect, layer } from "@effect/vitest";
import { Context, Effect, FileSystem, Layer, Path } from "effect";

import { LoopGuard } from "../../src/mcp/middleware/loop-guard";
import {
  acquireTestApp,
  callTool,
  initializeSession,
  makeConfig,
} from "../helpers/mcp-test-client";

const createWorkspace = Effect.fn("HardeningTest.setup")(function* () {
  const fs = yield* FileSystem.FileSystem;
  const pathService = yield* Path.Path;
  const base = yield* fs.makeTempDirectoryScoped({ prefix: "gwh-hardening-" });
  const workspaceDir = pathService.join(base, "workspace");
  yield* fs.makeDirectory(workspaceDir, { recursive: true });
  return { fs, pathService, workspaceDir };
});

const makeLoopGuard = Effect.gen(function* () {
  const services = yield* Layer.build(LoopGuard.layer);
  return Context.get(services, LoopGuard);
});

layer(NodeServices.layer, { excludeTestServices: true })(
  "Phase 2.5 hardening: fingerprint deletion recovery",
  (scopedIt) => {
    scopedIt.effect("allows write after directory delete or external deletion of a read file", () =>
      Effect.gen(function* () {
        const { fs, pathService, workspaceDir } = yield* createWorkspace();
        yield* fs.makeDirectory(pathService.join(workspaceDir, "dir"), { recursive: true });
        yield* fs.writeFileString(pathService.join(workspaceDir, "dir", "a.txt"), "v1\n");
        yield* fs.writeFileString(pathService.join(workspaceDir, "solo.txt"), "s1\n");

        const app = yield* acquireTestApp(makeConfig({ cwd: workspaceDir }));
        const { sessionId } = yield* initializeSession({ handler: app.handler });
        const run = (id: number, name: string, args: Record<string, unknown>) =>
          callTool({ handler: app.handler, id, name, args, sessionId });

        yield* run(2, "read", { path: "dir/a.txt" });
        yield* run(3, "delete_file", { path: "dir", recursive: true });
        const recreated = yield* run(4, "write", { path: "dir/a.txt", content: "v2\n" });
        expect(recreated.isError).toBe(false);

        yield* run(5, "read", { path: "solo.txt" });
        yield* fs.remove(pathService.join(workspaceDir, "solo.txt"));
        const rewritten = yield* run(6, "write", { path: "solo.txt", content: "s2\n" });
        expect(rewritten.isError).toBe(false);
      }),
    );
  },
);

layer(NodeServices.layer, { excludeTestServices: true })(
  "Phase 2.5 hardening: protected subtrees",
  (scopedIt) => {
    scopedIt.effect(
      "blocks directory move, overwrite, and recursive delete over protected files",
      () =>
        Effect.gen(function* () {
          const { fs, pathService, workspaceDir } = yield* createWorkspace();
          yield* fs.makeDirectory(pathService.join(workspaceDir, "certs"), { recursive: true });
          yield* fs.writeFileString(pathService.join(workspaceDir, "certs", "server.pem"), "KEY\n");
          yield* fs.makeDirectory(pathService.join(workspaceDir, "other"), { recursive: true });
          yield* fs.writeFileString(pathService.join(workspaceDir, "other", "ok.txt"), "ok\n");

          const app = yield* acquireTestApp(makeConfig({ cwd: workspaceDir }));
          const { sessionId } = yield* initializeSession({ handler: app.handler });

          const calls = [
            { name: "move_file", args: { source: "certs", destination: "moved-certs" } },
            { name: "delete_file", args: { path: "certs", recursive: true } },
            { name: "move_file", args: { source: "other", destination: "certs", overwrite: true } },
          ];
          for (const [index, call] of calls.entries()) {
            const res = yield* callTool({
              handler: app.handler,
              id: 10 + index,
              name: call.name,
              args: call.args,
              sessionId,
            });
            expect(res.isError, call.name).toBe(true);
            expect(res.content[0]?.text, call.name).toContain("protected");
          }
        }),
    );
  },
);

layer(NodeServices.layer, { excludeTestServices: true })(
  "Phase 2.5 hardening: LoopGuard unit normalization & pre-check",
  (scopedIt) => {
    scopedIt.effect("normalizes .. segments in edit streaks and avoids false pre-breaks", () =>
      Effect.gen(function* () {
        const guard = yield* makeLoopGuard;
        for (const [index, p] of ["src/a.ts", "src/sub/../a.ts", "./src/a.ts"].entries()) {
          const v = yield* guard.record({
            tool: "edit",
            args: { path: p, n: index },
            output: `ok ${index}`,
            failed: false,
          });
          expect(v.level).toBe("none");
        }
        const fourth = yield* guard.record({
          tool: "edit",
          args: { path: "src/x/../a.ts", n: 3 },
          output: "ok 3",
          failed: false,
        });
        expect(fourth.level).toBe("nudge");

        const grep = { tool: "grep", args: { pattern: "q" }, output: "none", failed: false };
        for (let i = 0; i < 4; i += 1) {
          yield* guard.record(grep);
        }
        const preBreak = yield* guard.checkBefore({ tool: "grep", args: { pattern: "q" } });
        expect(preBreak.level).toBe("break");
        yield* guard.record({ tool: "read", args: { path: "a" }, output: "hi", failed: false });
        const afterOther = yield* guard.checkBefore({ tool: "grep", args: { pattern: "q" } });
        expect(afterOther.level).toBe("none");
      }),
    );
  },
);

layer(NodeServices.layer, { excludeTestServices: true })(
  "Phase 2.5 hardening: pre-execution LoopGuard on failing bash",
  (scopedIt) => {
    scopedIt.effect("blocks 5th identical failing bash call before executing side effects", () =>
      Effect.gen(function* () {
        const { fs, pathService, workspaceDir } = yield* createWorkspace();
        const app = yield* acquireTestApp(makeConfig({ cwd: workspaceDir }));
        const { sessionId } = yield* initializeSession({ handler: app.handler });
        const cmd =
          "node -e \"const fs=require('node:fs'); fs.appendFileSync('runs.log', 'x'); console.error('same-fail'); process.exit(1)\"";

        const results = [];
        for (let i = 0; i < 5; i += 1) {
          const res = yield* callTool({
            handler: app.handler,
            id: 2 + i,
            name: "bash",
            args: { command: cmd },
            sessionId,
          });
          results.push(res);
        }
        expect(results[2]?.isError).toBe(true);
        expect(results[2]?.content[0]?.text).toContain("Loop guard");
        expect(results[4]?.isError).toBe(true);
        expect(results[4]?.content[0]?.text).toContain("Loop guard tripped");

        const runs = yield* fs.readFileString(pathService.join(workspaceDir, "runs.log"));
        expect(runs.length).toBe(4);
      }),
    );
  },
);
