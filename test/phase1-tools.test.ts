import * as fs from "node:fs/promises";
import * as path from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "@effect/vitest";

import {
  callTool,
  createPhase1Fixture,
  createTestApp,
  initializeSession,
  makeConfig,
} from "./helpers/mcp-test-client";

let baseDir = "";
let workspaceDir = "";
let disposeApp: (() => Promise<void>) | undefined;

const setupWorkspace = async () => {
  const fixture = await createPhase1Fixture();
  baseDir = fixture.base;
  workspaceDir = fixture.workspaceDir;
};

const cleanupWorkspace = async () => {
  if (disposeApp !== undefined) {
    await disposeApp();
    disposeApp = undefined;
  }
  if (baseDir !== "") {
    await fs.rm(baseDir, { recursive: true, force: true });
  }
};

describe("Phase 1: dynamic instructions and find confinement", () => {
  beforeEach(setupWorkspace);
  afterEach(cleanupWorkspace);

  it("injects AGENTS.md, skills, and package scripts into initialize instructions", async () => {
    const app = createTestApp(makeConfig(workspaceDir));
    disposeApp = app.dispose;

    const { instructions } = await initializeSession(app.handler);
    expect(instructions).toContain("Follow strict Effect patterns.");
    expect(instructions).toContain("demo-skill: Demo skill description");
    expect(instructions).toContain("Project: demo-workspace | packageManager: pnpm");
    expect(instructions).toContain("lint, test");
  });

  it("confines find patterns and filters out escaping symlinks", async () => {
    const app = createTestApp(makeConfig(workspaceDir, true));
    disposeApp = app.dispose;
    const { sessionId } = await initializeSession(app.handler);

    const bad = await callTool(app.handler, 2, "find", { pattern: "../outside/*.txt" }, sessionId);
    expect(bad.isError).toBe(true);

    const listed = await callTool(app.handler, 3, "find", { pattern: "*.txt" }, sessionId);
    expect(listed.isError).toBe(false);
    const text = listed.content[0]?.text ?? "";
    expect(text).toContain("a.txt");
    expect(text).not.toContain("leak.txt");
  });
});

describe("Phase 1: multimodal read and read_many", () => {
  beforeEach(setupWorkspace);
  afterEach(cleanupWorkspace);

  it("returns native MCP image blocks from read and read_many", async () => {
    const app = createTestApp(makeConfig(workspaceDir, true));
    disposeApp = app.dispose;
    const { sessionId } = await initializeSession(app.handler);

    const imgRes = await callTool(app.handler, 2, "read", { path: "pixel.png" }, sessionId);
    expect(imgRes.isError).toBe(false);
    expect(imgRes.content.some((b) => b.type === "image" && b.mimeType === "image/png")).toBe(true);

    const batchRes = await callTool(
      app.handler,
      3,
      "read_many",
      {
        files: [{ path: "a.txt", offset: 2, limit: 1 }, { path: "b.txt" }, { path: "pixel.png" }],
      },
      sessionId,
    );
    expect(batchRes.isError).toBe(false);
    const textBlocks = batchRes.content.filter((b) => b.type === "text");
    expect(textBlocks).toHaveLength(1);
    expect(textBlocks[0]?.text).toContain("=== a.txt ===");
    expect(textBlocks[0]?.text).toContain("two");
    expect(textBlocks[0]?.text).toContain("=== b.txt ===");
    expect(textBlocks[0]?.text).toContain("hello world");
    expect(batchRes.content.some((b) => b.type === "image" && b.mimeType === "image/png")).toBe(
      true,
    );
  });
});

describe("Phase 1: atomic multi_edit", () => {
  beforeEach(setupWorkspace);
  afterEach(cleanupWorkspace);

  it("applies multi_edit atomically and avoids partial writes on failure", async () => {
    const app = createTestApp(makeConfig(workspaceDir));
    disposeApp = app.dispose;
    const { sessionId } = await initializeSession(app.handler);

    const failed = await callTool(
      app.handler,
      2,
      "multi_edit",
      {
        files: [
          { path: "a.txt", edits: [{ oldText: "two", newText: "TWO" }] },
          { path: "b.txt", edits: [{ oldText: "missing", newText: "X" }] },
        ],
      },
      sessionId,
    );
    expect(failed.isError).toBe(true);
    expect(await fs.readFile(path.join(workspaceDir, "a.txt"), "utf8")).toBe("one\ntwo\nthree\n");

    const ok = await callTool(
      app.handler,
      3,
      "multi_edit",
      {
        files: [
          { path: "a.txt", edits: [{ oldText: "two", newText: "TWO" }] },
          { path: "b.txt", edits: [{ oldText: "world", newText: "harness" }] },
        ],
      },
      sessionId,
    );
    expect(ok.isError).toBe(false);
    expect(ok.content[0]?.text).toContain("Successfully edited 2 file(s)");
    expect(await fs.readFile(path.join(workspaceDir, "b.txt"), "utf8")).toBe("hello harness\n");
  });
});

describe("Phase 1: move_file and delete_file", () => {
  beforeEach(setupWorkspace);
  afterEach(cleanupWorkspace);

  it("moves and deletes files safely while protecting the workspace root", async () => {
    const app = createTestApp(makeConfig(workspaceDir));
    disposeApp = app.dispose;
    const { sessionId } = await initializeSession(app.handler);

    const mv = await callTool(
      app.handler,
      2,
      "move_file",
      { source: "b.txt", destination: "nested/moved.txt" },
      sessionId,
    );
    expect(mv.isError).toBe(false);

    const delRoot = await callTool(
      app.handler,
      3,
      "delete_file",
      { path: ".", recursive: true },
      sessionId,
    );
    expect(delRoot.isError).toBe(true);

    const delDirNoRec = await callTool(
      app.handler,
      4,
      "delete_file",
      { path: "nested" },
      sessionId,
    );
    expect(delDirNoRec.isError).toBe(true);

    const delDirRec = await callTool(
      app.handler,
      5,
      "delete_file",
      { path: "nested", recursive: true },
      sessionId,
    );
    expect(delDirRec.isError).toBe(false);
  });
});

describe("Phase 1: verify", () => {
  beforeEach(setupWorkspace);
  afterEach(cleanupWorkspace);

  it("runs explicit checks through verify and formats pass/fail report", async () => {
    const app = createTestApp(makeConfig(workspaceDir));
    disposeApp = app.dispose;
    const { sessionId } = await initializeSession(app.handler);

    const res = await callTool(
      app.handler,
      2,
      "verify",
      {
        commands: [
          { name: "pass-check", command: "node -e \"console.log('ok')\"" },
          { name: "fail-check", command: "node -e \"console.error('boom'); process.exit(2)\"" },
        ],
      },
      sessionId,
    );
    expect(res.isError).toBe(false);
    const report = res.content[0]?.text ?? "";
    expect(report).toContain("Verification FAIL: 1/2 check(s) passed.");
    expect(report).toContain("[PASS] pass-check");
    expect(report).toContain("[FAIL] fail-check");
    expect(report).toContain("boom");
  });
});
