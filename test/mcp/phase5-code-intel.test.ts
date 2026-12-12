import { NodeServices } from "@effect/platform-node";
import { expect, layer } from "@effect/vitest";
import { Effect, FileSystem, Path } from "effect";

import {
  acquireTestApp,
  callTool,
  initializeSession,
  makeConfig,
} from "../helpers/mcp-test-client";

const TS_CONFIG = `{
  "compilerOptions": {
    "target": "ESNext",
    "module": "ESNext",
    "moduleResolution": "Bundler",
    "strict": true,
    "noEmit": true
  },
  "include": ["src"]
}`;

const setupPhase5Workspace = Effect.fn("Phase5E2E.setup")(function* () {
  const fs = yield* FileSystem.FileSystem;
  const pathService = yield* Path.Path;
  const dir = yield* fs.makeTempDirectoryScoped({ prefix: "gwh-p5-e2e-" });
  yield* fs.makeDirectory(pathService.join(dir, ".harness"), { recursive: true });
  yield* fs.makeDirectory(pathService.join(dir, "src"), { recursive: true });
  yield* fs.writeFileString(
    pathService.join(dir, ".harness", "config.json"),
    '{"lsp":{"enabled":true,"oxlint":false,"postEditTimeoutMs":4000}}',
  );
  yield* fs.writeFileString(pathService.join(dir, "tsconfig.json"), TS_CONFIG);
  yield* fs.writeFileString(
    pathService.join(dir, "src", "math.ts"),
    "export const add = (a: number, b: number): number => a + b;\n",
  );
  yield* fs.writeFileString(
    pathService.join(dir, "src", "app.ts"),
    "import { add } from './math';\nexport const total = add(1, 2);\n",
  );
  return { fs, pathService, dir };
});

const assertCodeIntelQueries = Effect.fn("Phase5E2E.codeIntel")(function* (
  handler: (req: Request) => Promise<Response>,
  sessionId: string | null,
) {
  const outline = yield* callTool({
    handler,
    id: 2,
    name: "code_intel",
    args: { action: "outline", path: "src/math.ts" },
    sessionId,
  });
  expect(outline.isError).toBe(false);
  expect(outline.content[0]?.text).toContain("add");

  const def = yield* callTool({
    handler,
    id: 3,
    name: "code_intel",
    args: { action: "definition", path: "src/app.ts", line: 2, character: 22 },
    sessionId,
  });
  expect(def.isError).toBe(false);
  expect(def.content[0]?.text).toContain("src/math.ts:1:14");

  const map = yield* callTool({
    handler,
    id: 4,
    name: "code_intel",
    args: { action: "repo_map" },
    sessionId,
  });
  expect(map.isError).toBe(false);
  expect(map.content[0]?.text).toContain("src/math.ts");
  expect(map.content[0]?.text).toContain("src/app.ts");

  const escape = yield* callTool({
    handler,
    id: 5,
    name: "code_intel",
    args: { action: "outline", path: "../outside.ts" },
    sessionId,
  });
  expect(escape.isError).toBe(true);
});

const assertPostEditDiagnostics = Effect.fn("Phase5E2E.postEdit")(function* (
  handler: (req: Request) => Promise<Response>,
  sessionId: string | null,
) {
  const broken = yield* callTool({
    handler,
    id: 6,
    name: "edit",
    args: {
      path: "src/app.ts",
      edits: [{ oldText: "add(1, 2)", newText: "add('bad', 2)" }],
    },
    sessionId,
  });
  expect(broken.isError).toBe(false);
  expect(broken.content[0]?.text).toContain("[New diagnostics]");

  const fixed = yield* callTool({
    handler,
    id: 7,
    name: "edit",
    args: {
      path: "src/app.ts",
      edits: [{ oldText: "add('bad', 2)", newText: "add(3, 4)" }],
    },
    sessionId,
  });
  expect(fixed.isError).toBe(false);
  expect(fixed.content[0]?.text).not.toContain("[New diagnostics]");
});

const assertTaskArtifactLinks = Effect.fn("Phase5E2E.artifactLinks")(function* (
  handler: (req: Request) => Promise<Response>,
  sessionId: string | null,
) {
  yield* callTool({
    handler,
    id: 9,
    name: "workspace_info",
    args: {
      action: "task_set",
      goal: "Complete Phase 5",
      tasks: [{ id: "T1", title: "Verify", status: "done" }],
    },
    sessionId,
  });
  const badLink = yield* callTool({
    handler,
    id: 10,
    name: "workspace_info",
    args: { action: "task_update", id: "T1", artifacts: ["../secret.txt"] },
    sessionId,
  });
  expect(badLink.isError).toBe(true);

  const linked = yield* callTool({
    handler,
    id: 11,
    name: "workspace_info",
    args: {
      action: "task_update",
      id: "T1",
      artifacts: [".harness/artifacts/p5-verify.md"],
    },
    sessionId,
  });
  expect(linked.isError).toBe(false);
});

const assertEvidenceArtifacts = Effect.fn("Phase5E2E.artifacts")(function* (
  handler: (req: Request) => Promise<Response>,
  sessionId: string | null,
) {
  const verify = yield* callTool({
    handler,
    id: 8,
    name: "verify",
    args: {
      commands: [{ name: "ok", command: "node -e \"console.log('ok')\"" }],
      saveArtifact: "p5-verify",
    },
    sessionId,
  });
  expect(verify.isError).toBe(false);
  expect(verify.content[0]?.text).toContain("Artifact saved: .harness/artifacts/p5-verify.md");

  yield* assertTaskArtifactLinks(handler, sessionId);

  const snap = yield* callTool({
    handler,
    id: 12,
    name: "workspace_info",
    args: { action: "snapshot" },
    sessionId,
  });
  expect(snap.content[0]?.text).toContain(".harness/artifacts/p5-verify.md");
});

layer(NodeServices.layer, { excludeTestServices: true })(
  "Phase 5 E2E: code_intel, post-edit diagnostics, and evidence artifacts",
  (it) => {
    it.effect(
      "supports code_intel queries, appends post-edit LSP diagnostics, and links .harness/artifacts",
      () =>
        Effect.gen(function* () {
          const { dir } = yield* setupPhase5Workspace();
          const app = yield* acquireTestApp(makeConfig({ cwd: dir }));
          const { sessionId } = yield* initializeSession({ handler: app.handler });
          yield* assertCodeIntelQueries(app.handler, sessionId);
          yield* assertPostEditDiagnostics(app.handler, sessionId);
          yield* assertEvidenceArtifacts(app.handler, sessionId);
        }),
    );
  },
);
