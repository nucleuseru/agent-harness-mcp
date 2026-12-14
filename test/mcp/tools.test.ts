import { NodeServices } from "@effect/platform-node";
import { describe, expect, it as unitIt, layer } from "@effect/vitest";
import { Array as Arr, Effect } from "effect";

import { toMcpContentBlocks } from "../../src/mcp/tools/shared";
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

layer(NodeServices.layer, { excludeTestServices: true })("Phase 1: dynamic instructions", (it) => {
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
});

layer(NodeServices.layer, { excludeTestServices: true })(
  "Phase 1: multimodal read and batch",
  (it) => {
    it.effect("returns native MCP image blocks from read and batch", () =>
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
          name: "batch",
          args: {
            mode: "parallel",
            calls: [
              { id: "a", tool: "read", arguments: { path: "a.txt", offset: 2, limit: 1 } },
              { id: "b", tool: "read", arguments: { path: "b.txt" } },
              { id: "img", tool: "read", arguments: { path: "pixel.png" } },
            ],
          },
          sessionId,
        });
        expect(batchRes.isError).toBe(false);
        const textBlocks = Arr.filter(batchRes.content, (b) => b.type === "text");
        expect(textBlocks).toHaveLength(1);
        expect(textBlocks[0]?.text).toContain("two");
        expect(textBlocks[0]?.text).toContain("hello world");
        expect(
          Arr.some(batchRes.content, (b) => b.type === "image" && b.mimeType === "image/png"),
        ).toBe(true);
      }),
    );
  },
);
