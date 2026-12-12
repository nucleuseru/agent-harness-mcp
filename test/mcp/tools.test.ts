import { NodeServices } from "@effect/platform-node";
import { describe, expect, it as unitIt, layer } from "@effect/vitest";
import { Array as Arr, Effect, FileSystem, Path } from "effect";

import { toMcpContentBlocks } from "../../src/mcp/tools/agent-tool-adapter";
import {
  acquireTestApp,
  callTool,
  createPhase1Fixture,
  initializeSession,
  makeConfig,
} from "../helpers/mcp-test-client";

describe("Multimodal content coalescing", () => {
  unitIt("coalesces multiple text blocks into one while preserving image blocks", () => {
    const imgA = new Uint8Array([1, 2, 3]);
    const imgB = new Uint8Array([4, 5, 6]);
    const result = toMcpContentBlocks([
      { type: "text", text: "first part" },
      { type: "image", data: imgA, mimeType: "image/png" },
      { type: "text", text: "second part" },
      { type: "image", data: imgB, mimeType: "image/jpeg" },
    ]);

    expect(result).toHaveLength(3);
    expect(result[0]).toEqual({ type: "text", text: "first part\n\nsecond part" });
    expect(result[1]).toEqual({ type: "image", data: imgA, mimeType: "image/png" });
    expect(result[2]).toEqual({ type: "image", data: imgB, mimeType: "image/jpeg" });
  });
});

layer(NodeServices.layer, { excludeTestServices: true })(
  "Phase 1: dynamic instructions and find confinement",
  (it) => {
    it.effect("injects AGENTS.md, skills, and package scripts into initialize instructions", () =>
      Effect.gen(function* () {
        const { workspaceDir } = yield* createPhase1Fixture();
        const app = yield* acquireTestApp(makeConfig({ cwd: workspaceDir }));
        const { instructions } = yield* initializeSession({ handler: app.handler });

        expect(instructions).toContain("Follow strict Effect patterns.");
        expect(instructions).toContain("demo-skill: Demo skill description");
        expect(instructions).toContain("Project: demo-workspace | packageManager: pnpm");
        expect(instructions).toContain("lint, test");
      }),
    );

    it.effect("confines find patterns and filters out escaping symlinks", () =>
      Effect.gen(function* () {
        const { workspaceDir } = yield* createPhase1Fixture();
        const app = yield* acquireTestApp(makeConfig({ cwd: workspaceDir, readOnly: true }));
        const { sessionId } = yield* initializeSession({ handler: app.handler });

        const bad = yield* callTool({
          handler: app.handler,
          id: 2,
          name: "find",
          args: { pattern: "../outside/*.txt" },
          sessionId,
        });
        expect(bad.isError).toBe(true);

        const listed = yield* callTool({
          handler: app.handler,
          id: 3,
          name: "find",
          args: { pattern: "*.txt" },
          sessionId,
        });
        expect(listed.isError).toBe(false);
        const text = listed.content[0]?.text ?? "";
        expect(text).toContain("a.txt");
        expect(text).not.toContain("leak.txt");
      }),
    );
  },
);

layer(NodeServices.layer, { excludeTestServices: true })(
  "Phase 1: multimodal read and read_many",
  (it) => {
    it.effect("returns native MCP image blocks from read and read_many", () =>
      Effect.gen(function* () {
        const { workspaceDir } = yield* createPhase1Fixture();
        const app = yield* acquireTestApp(makeConfig({ cwd: workspaceDir, readOnly: true }));
        const { sessionId } = yield* initializeSession({ handler: app.handler });

        const imgRes = yield* callTool({
          handler: app.handler,
          id: 2,
          name: "read",
          args: { path: "pixel.png" },
          sessionId,
        });
        expect(imgRes.isError).toBe(false);
        expect(
          Arr.some(imgRes.content, (b) => b.type === "image" && b.mimeType === "image/png"),
        ).toBe(true);

        const batchRes = yield* callTool({
          handler: app.handler,
          id: 3,
          name: "read_many",
          args: {
            files: [
              { path: "a.txt", offset: 2, limit: 1 },
              { path: "b.txt" },
              { path: "pixel.png" },
            ],
          },
          sessionId,
        });
        expect(batchRes.isError).toBe(false);
        const textBlocks = Arr.filter(batchRes.content, (b) => b.type === "text");
        expect(textBlocks).toHaveLength(1);
        expect(textBlocks[0]?.text).toContain("=== a.txt ===");
        expect(textBlocks[0]?.text).toContain("two");
        expect(textBlocks[0]?.text).toContain("=== b.txt ===");
        expect(textBlocks[0]?.text).toContain("hello world");
        expect(
          Arr.some(batchRes.content, (b) => b.type === "image" && b.mimeType === "image/png"),
        ).toBe(true);
      }),
    );
  },
);

layer(NodeServices.layer, { excludeTestServices: true })("Phase 1: atomic multi_edit", (it) => {
  it.effect("applies multi_edit atomically and avoids partial writes on failure", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const pathService = yield* Path.Path;
      const { workspaceDir } = yield* createPhase1Fixture();
      const app = yield* acquireTestApp(makeConfig({ cwd: workspaceDir }));
      const { sessionId } = yield* initializeSession({ handler: app.handler });

      const failed = yield* callTool({
        handler: app.handler,
        id: 2,
        name: "multi_edit",
        args: {
          files: [
            { path: "a.txt", edits: [{ oldText: "two", newText: "TWO" }] },
            { path: "b.txt", edits: [{ oldText: "missing", newText: "X" }] },
          ],
        },
        sessionId,
      });
      expect(failed.isError).toBe(true);
      const unchangedA = yield* fs.readFileString(pathService.join(workspaceDir, "a.txt"), "utf8");
      expect(unchangedA).toBe("one\ntwo\nthree\n");

      const ok = yield* callTool({
        handler: app.handler,
        id: 3,
        name: "multi_edit",
        args: {
          files: [
            { path: "a.txt", edits: [{ oldText: "two", newText: "TWO" }] },
            { path: "b.txt", edits: [{ oldText: "world", newText: "harness" }] },
          ],
        },
        sessionId,
      });
      expect(ok.isError).toBe(false);
      expect(ok.content[0]?.text).toContain("Successfully edited 2 file(s)");
      const updatedB = yield* fs.readFileString(pathService.join(workspaceDir, "b.txt"), "utf8");
      expect(updatedB).toBe("hello harness\n");
    }),
  );
});

layer(NodeServices.layer, { excludeTestServices: true })(
  "Phase 1: move_file and delete_file",
  (it) => {
    it.effect("moves and deletes files safely while protecting the workspace root", () =>
      Effect.gen(function* () {
        const { workspaceDir } = yield* createPhase1Fixture();
        const app = yield* acquireTestApp(makeConfig({ cwd: workspaceDir }));
        const { sessionId } = yield* initializeSession({ handler: app.handler });

        const mv = yield* callTool({
          handler: app.handler,
          id: 2,
          name: "move_file",
          args: { source: "b.txt", destination: "nested/moved.txt" },
          sessionId,
        });
        expect(mv.isError).toBe(false);

        const delRoot = yield* callTool({
          handler: app.handler,
          id: 3,
          name: "delete_file",
          args: { path: ".", recursive: true },
          sessionId,
        });
        expect(delRoot.isError).toBe(true);

        const delDirNoRec = yield* callTool({
          handler: app.handler,
          id: 4,
          name: "delete_file",
          args: { path: "nested" },
          sessionId,
        });
        expect(delDirNoRec.isError).toBe(true);

        const delDirRec = yield* callTool({
          handler: app.handler,
          id: 5,
          name: "delete_file",
          args: { path: "nested", recursive: true },
          sessionId,
        });
        expect(delDirRec.isError).toBe(false);
      }),
    );
  },
);

layer(NodeServices.layer, { excludeTestServices: true })("Phase 1: verify", (it) => {
  it.effect("runs explicit checks through verify and formats pass/fail report", () =>
    Effect.gen(function* () {
      const { workspaceDir } = yield* createPhase1Fixture();
      const app = yield* acquireTestApp(makeConfig({ cwd: workspaceDir }));
      const { sessionId } = yield* initializeSession({ handler: app.handler });

      const res = yield* callTool({
        handler: app.handler,
        id: 2,
        name: "verify",
        args: {
          commands: [
            { name: "pass-check", command: "node -e \"console.log('ok')\"" },
            { name: "fail-check", command: "node -e \"console.error('boom'); process.exit(2)\"" },
          ],
        },
        sessionId,
      });
      expect(res.isError).toBe(false);
      const report = res.content[0]?.text ?? "";
      expect(report).toContain("Verification FAIL: 1/2 check(s) passed.");
      expect(report).toContain("[PASS] pass-check");
      expect(report).toContain("[FAIL] fail-check");
      expect(report).toContain("boom");
    }),
  );
});
