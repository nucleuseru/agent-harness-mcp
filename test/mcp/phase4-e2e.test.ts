import { NodeServices } from "@effect/platform-node";
import { expect, layer } from "@effect/vitest";
import { Array as Arr, Effect, FileSystem, Path, Schema, String as Str } from "effect";

import {
  acquireTestApp,
  callTool,
  initializeSession,
  makeConfig,
  postMcp,
  type WebHandler,
} from "../helpers/mcp-test-client";

const UnknownFromJsonString = Schema.fromJsonString(Schema.Unknown);

const createPhase4Workspace = Effect.fn("Phase4E2E.setup")(function* () {
  const fs = yield* FileSystem.FileSystem;
  const pathService = yield* Path.Path;
  const dir = yield* fs.makeTempDirectoryScoped({ prefix: "gwh-p4-e2e-" });
  yield* fs.makeDirectory(pathService.join(dir, ".harness"), { recursive: true });
  yield* fs.makeDirectory(pathService.join(dir, "src"), { recursive: true });
  yield* fs.makeDirectory(pathService.join(dir, "docs"), { recursive: true });
  yield* fs.writeFileString(
    pathService.join(dir, ".harness", "config.json"),
    '{"taskAnchor":{"enabled":true,"cadence":2},"bash":{"deniedPatterns":["forbidden_cmd"]}}',
  );
  yield* fs.writeFileString(pathService.join(dir, "src", "AGENTS.md"), "Always export pure fns.");
  yield* fs.writeFileString(pathService.join(dir, "src", "index.ts"), "export const a = 1;\n");
  yield* fs.writeFileString(pathService.join(dir, "docs", "readme.md"), "# Docs\n");
  return { fs, pathService, dir };
});

const readWorkspaceResource = Effect.fn("Phase4E2E.readResource")(function* (
  handler: WebHandler,
  sessionId: string | null,
  id: number,
) {
  const { json } = yield* postMcp({
    handler,
    body: {
      jsonrpc: "2.0",
      id,
      method: "resources/read",
      params: { uri: "workspace://info" },
    },
    sessionId,
  });
  const result = json.result as {
    readonly contents: ReadonlyArray<{ readonly uri: string; readonly text?: string }>;
  };
  return result.contents[0]?.text ?? "";
});

const setupTaskAndProgress = Effect.fn("Phase4E2E.setupTask")(function* (
  handler: WebHandler,
  sessionId: string | null,
) {
  const taskSet = yield* callTool({
    handler,
    id: 3,
    name: "workspace_info",
    args: {
      action: "task_set",
      goal: "Ship feature X",
      scopePaths: ["src"],
      tasks: [{ id: "T1", title: "Implement core", status: "in_progress" }],
    },
    sessionId,
  });
  expect(taskSet.isError).toBe(false);

  const prog = yield* callTool({
    handler,
    id: 4,
    name: "workspace_info",
    args: { action: "progress_append", entry: "Started T1 work" },
    sessionId,
  });
  expect(prog.isError).toBe(false);
});

const assertCheckpointRestore = Effect.fn("Phase4E2E.restore")(function* (params: {
  readonly handler: WebHandler;
  readonly sessionId: string | null;
  readonly dir: string;
  readonly cpId: string;
}) {
  const fs = yield* FileSystem.FileSystem;
  const pathService = yield* Path.Path;
  yield* callTool({
    handler: params.handler,
    id: 7,
    name: "write",
    args: { path: "src/index.ts", content: "export const a = 2;\n" },
    sessionId: params.sessionId,
  });

  const restore = yield* callTool({
    handler: params.handler,
    id: 8,
    name: "workspace_checkpoint",
    args: { action: "restore", id: params.cpId },
    sessionId: params.sessionId,
  });
  expect(restore.isError).toBe(false);

  const restoredIndex = yield* fs.readFileString(
    pathService.join(params.dir, "src/index.ts"),
    "utf8",
  );
  expect(restoredIndex).toBe("export const a = 1;\n");
});

const testWorkspaceInfoAndCheckpoints = Effect.fn("Phase4E2E.infoAndCheckpoints")(function* () {
  const { dir } = yield* createPhase4Workspace();
  const app = yield* acquireTestApp(makeConfig({ cwd: dir }));
  const { sessionId } = yield* initializeSession({ handler: app.handler });

  const cp = yield* callTool({
    handler: app.handler,
    id: 2,
    name: "workspace_checkpoint",
    args: { action: "create", label: "initial snapshot" },
    sessionId,
  });
  expect(cp.isError).toBe(false);
  const match = /Created checkpoint ([0-9a-f]+)/u.exec(cp.content[0]?.text ?? "");
  const cpId = match?.[1] ?? "";
  expect(cpId.length).toBeGreaterThanOrEqual(7);

  yield* setupTaskAndProgress(app.handler, sessionId);

  const resourceText = yield* readWorkspaceResource(app.handler, sessionId, 5);
  expect(resourceText).toContain("Ship feature X");
  expect(resourceText).toContain("Started T1 work");
  expect(resourceText).toContain("initial snapshot");

  const snap = yield* callTool({
    handler: app.handler,
    id: 6,
    name: "workspace_info",
    args: { action: "snapshot" },
    sessionId,
  });
  expect(snap.isError).toBe(false);
  expect(snap.content[0]?.text).toContain("Implement core");

  yield* assertCheckpointRestore({ handler: app.handler, sessionId, dir, cpId });
});

const assertSubtreeDeduplication = Effect.fn("Phase4E2E.subtree")(function* (
  handler: WebHandler,
  sessionId: string | null,
) {
  const r1 = yield* callTool({
    handler,
    id: 2,
    name: "read",
    args: { path: "src/index.ts" },
    sessionId,
  });
  expect(r1.isError).toBe(false);
  expect(r1.content[0]?.text).toContain("Always export pure fns.");

  const r2 = yield* callTool({
    handler,
    id: 3,
    name: "read",
    args: { path: "src/index.ts" },
    sessionId,
  });
  expect(r2.content[0]?.text).not.toContain("Always export pure fns.");
});

const assertTaskDriftAndAnchor = Effect.fn("Phase4E2E.taskAnchor")(function* (
  handler: WebHandler,
  sessionId: string | null,
) {
  yield* callTool({
    handler,
    id: 4,
    name: "workspace_info",
    args: {
      action: "task_set",
      goal: "Refactor src only",
      scopePaths: ["src"],
      tasks: [{ id: "T1", title: "Update index", status: "in_progress" }],
    },
    sessionId,
  });

  const driftEdit = yield* callTool({
    handler,
    id: 5,
    name: "write",
    args: { path: "docs/readme.md", content: "# Updated\n" },
    sessionId,
  });
  expect(driftEdit.isError).toBe(false);
  expect(driftEdit.content[0]?.text).toContain("[Task scope]");

  const secondMut = yield* callTool({
    handler,
    id: 6,
    name: "write",
    args: { path: "src/index.ts", content: "export const a = 3;\n" },
    sessionId,
  });
  expect(secondMut.isError).toBe(false);
  expect(secondMut.content[0]?.text).toContain("[Active task]");
});

const assertTraceLogWritten = Effect.fn("Phase4E2E.traces")(function* (dir: string) {
  const fs = yield* FileSystem.FileSystem;
  const pathService = yield* Path.Path;
  const traceDir = pathService.join(dir, ".harness", "traces");

  const hasIgnore = yield* fs.exists(pathService.join(traceDir, ".gitignore"));
  expect(hasIgnore).toBe(true);

  const entries = yield* fs.readDirectory(traceDir);
  const traceFiles = Arr.filter(entries, Str.endsWith(".jsonl"));
  expect(traceFiles.length).toBeGreaterThanOrEqual(1);

  const rawLog = yield* fs.readFileString(pathService.join(traceDir, traceFiles[0] ?? ""), "utf8");
  const lines = Arr.filter(Str.split("\n")(Str.trim(rawLog)), (line) => line.length > 0);
  expect(lines.length).toBeGreaterThanOrEqual(5);

  const parsed = (yield* Schema.decodeUnknownEffect(UnknownFromJsonString)(lines.at(-1))) as {
    readonly tool: string;
    readonly isError: boolean;
  };
  expect(parsed.tool).toBe("bash");
  expect(parsed.isError).toBe(true);
});

const testMiddlewareAndTraces = Effect.fn("Phase4E2E.middlewareAndTraces")(function* () {
  const { dir } = yield* createPhase4Workspace();
  const app = yield* acquireTestApp(makeConfig({ cwd: dir }));
  const { sessionId } = yield* initializeSession({ handler: app.handler });

  yield* assertSubtreeDeduplication(app.handler, sessionId);
  yield* assertTaskDriftAndAnchor(app.handler, sessionId);

  const blockedBash = yield* callTool({
    handler: app.handler,
    id: 7,
    name: "bash",
    args: { command: "echo forbidden_cmd" },
    sessionId,
  });
  expect(blockedBash.isError).toBe(true);
  expect(blockedBash.content[0]?.text).toContain("deniedPatterns");

  yield* assertTraceLogWritten(dir);

  const blockedVerify = yield* callTool({
    handler: app.handler,
    id: 8,
    name: "verify",
    args: { commands: [{ name: "bad", command: "echo forbidden_cmd" }] },
    sessionId,
  });
  expect(blockedVerify.isError).toBe(true);
  expect(blockedVerify.content[0]?.text).toContain("deniedPatterns");
});

layer(NodeServices.layer, { excludeTestServices: true })(
  "Phase 4 E2E: workspace_info, resource, and checkpoints",
  (it) => {
    it.effect(
      "manages tasks/progress, exposes live workspace://info, and restores checkpoints",
      () => testWorkspaceInfoAndCheckpoints(),
    );
  },
);

layer(NodeServices.layer, { excludeTestServices: true })(
  "Phase 4 E2E: subtree guidance, task anchor, denied bash, and JSONL traces",
  (it) => {
    it.effect(
      "injects subtree AGENTS.md once, emits task drift/anchor, blocks denied bash, logs traces",
      () => testMiddlewareAndTraces(),
    );
  },
);
