import { NodeServices } from "@effect/platform-node";
import { expect, layer } from "@effect/vitest";
import { Effect, FileSystem, Path, String as Str } from "effect";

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
    scopedIt.effect("rejects write and edit on protected paths", () =>
      Effect.gen(function* () {
        const { fs, pathService, workspaceDir } = yield* createWorkspace();
        yield* fs.makeDirectory(pathService.join(workspaceDir, ".harness"), { recursive: true });
        yield* fs.writeFileString(pathService.join(workspaceDir, ".harness", "config.json"), "{}");
        yield* fs.makeDirectory(pathService.join(workspaceDir, ".git"), { recursive: true });
        yield* fs.writeFileString(pathService.join(workspaceDir, ".git", "config"), "[core]\n");

        const app = yield* acquireTestApp(makeConfig({ cwd: workspaceDir }));
        const { sessionId } = yield* initializeSession({ handler: app.handler });

        const calls = [
          { name: "write", args: { path: ".env", content: "TOKEN=1\n" } },
          {
            name: "edit",
            args: { path: ".git/config", edits: [{ oldText: "[core]", newText: "x" }] },
          },
          { name: "write", args: { path: ".harness/config.json", content: "{}" } },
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
    scopedIt.effect("scrubs host secrets from bash", () =>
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
        expect(bashRes.content[0]?.text).not.toContain(SECRET_VALUE);
      }),
    );
  },
);

layer(NodeServices.layer, { excludeTestServices: true })(
  "tool middleware output spill",
  (scopedIt) => {
    scopedIt.effect("spills batch and bash outputs past their byte thresholds", () =>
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
          name: "batch",
          args: {
            mode: "parallel",
            calls: [
              { tool: "read", arguments: { path: "a.txt" } },
              { tool: "read", arguments: { path: "b.txt" } },
            ],
          },
          sessionId,
        });
        expect(many.content[0]?.text).toContain("Output truncated");
        expect(many.content[0]?.text).toContain(".harness/outputs/batch-");

        const bigBash = yield* callTool({
          handler: app.handler,
          id: 3,
          name: "bash",
          args: { command: "yes 0123456789abcdef | head -c 25000" },
          sessionId,
        });
        expect(bigBash.content[0]?.text).toContain("Output truncated");
        expect(bigBash.content[0]?.text).toContain(".harness/outputs/bash-");
      }),
    );
  },
);
