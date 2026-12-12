import { NodeServices } from "@effect/platform-node";
import { expect, layer } from "@effect/vitest";
import { Context, Effect, FileSystem, Layer, Path, String as Str } from "effect";

import { LoopGuard } from "../../src/mcp/middleware/loop-guard";
import {
  acquireTestApp,
  callTool,
  initializeSession,
  makeConfig,
} from "../helpers/mcp-test-client";

const SECRET_VALUE = "wah-test-secret-value-123456";
const SECRET_VARIABLE = "WAH_TEST_API_TOKEN";

const setTestSecret = (): void => {
  // @effect-diagnostics-next-line processEnv:off
  process.env[SECRET_VARIABLE] = SECRET_VALUE;
};

const clearTestSecret = (): void => {
  // @effect-diagnostics-next-line processEnv:off
  delete process.env[SECRET_VARIABLE];
};

const makeLoopGuard = Effect.gen(function* () {
  const services = yield* Layer.build(LoopGuard.layer);
  return Context.get(services, LoopGuard);
});

const editCall = (n: number, path: string) => ({
  tool: "edit",
  args: { path, n },
  output: `ok ${n}`,
  failed: false,
  rootRealPath: "/repo",
});

const testCrossFileNudge = Effect.fn("LoopGuard.crossFile")(function* () {
  const guard = yield* makeLoopGuard;
  for (let index = 1; index <= 5; index += 1) {
    const res = yield* guard.record({
      tool: index % 2 === 0 ? "write" : "edit",
      args: { path: `src/f${index}.ts`, n: index },
      output: "ok",
      failed: false,
      rootRealPath: "/repo",
    });
    expect(res.level).toBe("none");
  }
  const sixth = yield* guard.record({
    tool: "multi_edit",
    args: { files: [{ path: "src/f6.ts", edits: [] }] },
    output: "ok",
    failed: false,
    rootRealPath: "/repo",
  });
  expect(sixth.level).toBe("nudge");
  expect(sixth.message).toContain("6 file edits across 6 file(s)");

  yield* guard.record({
    tool: "verify",
    args: {},
    output: "Verification PASS: 1/1 check(s) passed.",
    failed: false,
  });
  const afterVerify = yield* guard.record(editCall(7, "src/f7.ts"));
  expect(afterVerify.level).toBe("none");
});

layer(NodeServices.layer, { excludeTestServices: true })("LoopGuard", (scopedIt) => {
  scopedIt.effect("nudges at 3 identical calls, breaks at 5, and exempts polling", () =>
    Effect.gen(function* () {
      const guard = yield* makeLoopGuard;
      const call = { tool: "grep", args: { pattern: "x" }, output: "none", failed: false };
      const levels = [];
      for (let index = 0; index < 5; index += 1) {
        levels.push((yield* guard.record(call)).level);
      }
      expect(levels).toEqual(["none", "none", "nudge", "nudge", "break"]);

      const poll = { tool: "process_read", args: { id: "p" }, output: "same", failed: false };
      for (let index = 0; index < 6; index += 1) {
        expect((yield* guard.record(poll)).level).toBe("none");
      }
    }),
  );

  scopedIt.effect("normalizes edit-streak paths and resets on passing verify", () =>
    Effect.gen(function* () {
      const guard = yield* makeLoopGuard;
      const variants = ["src/a.ts", "./src/a.ts", "/repo/src/a.ts"];
      for (const [index, variant] of variants.entries()) {
        expect((yield* guard.record(editCall(index + 1, variant))).level).toBe("none");
      }
      expect((yield* guard.record(editCall(4, "src/./a.ts"))).level).toBe("nudge");
      yield* guard.record({
        tool: "verify",
        args: {},
        output: "Verification PASS: 1/1 check(s) passed.",
        failed: false,
      });
      expect((yield* guard.record(editCall(5, "src/a.ts"))).level).toBe("none");
    }),
  );

  scopedIt.effect("nudges after 6 edits across distinct files and resets on passing verify", () =>
    testCrossFileNudge(),
  );
});

const createWorkspace = Effect.fn("MiddlewareTest.setup")(function* () {
  const fs = yield* FileSystem.FileSystem;
  const pathService = yield* Path.Path;
  const base = yield* fs.makeTempDirectoryScoped({ prefix: "gwh-mw-" });
  const workspaceDir = pathService.join(base, "workspace");
  yield* fs.makeDirectory(workspaceDir, { recursive: true });
  return { fs, pathService, workspaceDir };
});

layer(NodeServices.layer, { excludeTestServices: true })(
  "tool middleware protected paths",
  (scopedIt) => {
    scopedIt.effect(
      "rejects write, multi_edit, move_file, and delete_file on protected paths",
      () =>
        Effect.gen(function* () {
          const { fs, pathService, workspaceDir } = yield* createWorkspace();
          yield* fs.makeDirectory(pathService.join(workspaceDir, ".harness"), { recursive: true });
          yield* fs.writeFileString(
            pathService.join(workspaceDir, ".harness", "config.json"),
            "{}",
          );
          yield* fs.makeDirectory(pathService.join(workspaceDir, ".git"), { recursive: true });
          yield* fs.writeFileString(pathService.join(workspaceDir, ".git", "config"), "[core]\n");

          const app = yield* acquireTestApp(makeConfig({ cwd: workspaceDir }));
          const { sessionId } = yield* initializeSession({ handler: app.handler });

          const calls = [
            { name: "write", args: { path: ".env", content: "TOKEN=1\n" } },
            {
              name: "multi_edit",
              args: {
                files: [{ path: ".git/config", edits: [{ oldText: "[core]", newText: "x" }] }],
              },
            },
            { name: "move_file", args: { source: ".harness", destination: "backup" } },
            { name: "delete_file", args: { path: ".harness", recursive: true } },
          ];
          for (const [index, call] of calls.entries()) {
            const res = yield* callTool({
              handler: app.handler,
              id: 2 + index,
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
  "tool middleware env scrubbing",
  (scopedIt) => {
    scopedIt.effect("scrubs host secrets from bash, process_start, and verify", () =>
      Effect.gen(function* () {
        const { workspaceDir } = yield* createWorkspace();
        yield* Effect.acquireRelease(Effect.sync(setTestSecret), () =>
          Effect.sync(clearTestSecret),
        );
        const app = yield* acquireTestApp(makeConfig({ cwd: workspaceDir }));
        const { sessionId } = yield* initializeSession({ handler: app.handler });
        const checkCmd = "env | grep WAH_TEST || echo scrubbed";

        const bashRes = yield* callTool({
          handler: app.handler,
          id: 2,
          name: "bash",
          args: { command: checkCmd },
          sessionId,
        });
        expect(bashRes.content[0]?.text).toContain("scrubbed");

        const procRes = yield* callTool({
          handler: app.handler,
          id: 3,
          name: "process_start",
          args: { command: checkCmd, waitMs: 500 },
          sessionId,
        });
        expect(procRes.content[0]?.text).toContain("scrubbed");
        expect(procRes.content[0]?.text).not.toContain(SECRET_VALUE);

        const verifyRes = yield* callTool({
          handler: app.handler,
          id: 4,
          name: "verify",
          args: { commands: [{ name: "env", command: checkCmd }], includePassingOutput: true },
          sessionId,
        });
        expect(verifyRes.content[0]?.text).toContain("scrubbed");
        expect(verifyRes.content[0]?.text).not.toContain(SECRET_VALUE);
      }),
    );
  },
);

layer(NodeServices.layer, { excludeTestServices: true })(
  "tool middleware spill and loop guard",
  (scopedIt) => {
    scopedIt.effect(
      "spills read_many past 40 KB and detects loops even on spilled bash output",
      () =>
        Effect.gen(function* () {
          const { fs, pathService, workspaceDir } = yield* createWorkspace();
          const chunk = `${Str.repeat(25_000)("a")}\n`;
          yield* fs.writeFileString(pathService.join(workspaceDir, "a.txt"), chunk);
          yield* fs.writeFileString(pathService.join(workspaceDir, "b.txt"), chunk);

          const app = yield* acquireTestApp(makeConfig({ cwd: workspaceDir }));
          const { sessionId } = yield* initializeSession({ handler: app.handler });

          const many = yield* callTool({
            handler: app.handler,
            id: 2,
            name: "read_many",
            args: { files: [{ path: "a.txt" }, { path: "b.txt" }] },
            sessionId,
          });
          expect(many.content[0]?.text).toContain("Output truncated");
          expect(many.content[0]?.text).toContain(".harness/outputs/read_many-");

          const texts: Array<string> = [];
          for (let index = 0; index < 5; index += 1) {
            const res = yield* callTool({
              handler: app.handler,
              id: 10 + index,
              name: "bash",
              args: { command: "yes 0123456789abcdef | head -c 25000" },
              sessionId,
            });
            texts.push(res.content[0]?.text ?? "");
          }
          expect(texts[0]).toContain("Output truncated");
          expect(texts[2]).toContain("Loop guard");
          expect(texts[4]).toContain("Loop guard tripped");
        }),
    );
  },
);
