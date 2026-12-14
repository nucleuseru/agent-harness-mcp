import { NodeServices } from "@effect/platform-node";
import { expect, layer } from "@effect/vitest";
import { Array as Arr, Effect, FileSystem, Option, Path } from "effect";

import {
  acquireTestApp,
  callTool,
  initializeSession,
  makeConfig,
  type ToolCallResultPayload,
} from "../helpers/mcp-test-client";

const ONE_PIXEL_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
  "base64",
);

const firstText = (result: ToolCallResultPayload): string => {
  const found = Arr.findFirst(result.content, (block) => block.type === "text");
  return Option.isSome(found) ? (found.value.text ?? "") : "";
};

const createBatchWorkspace = Effect.fn("BatchTest.setup")(function* () {
  const fs = yield* FileSystem.FileSystem;
  const pathService = yield* Path.Path;
  const dir = yield* fs.makeTempDirectoryScoped({ prefix: "gwh-batch-" });
  yield* fs.writeFileString(pathService.join(dir, "hello.txt"), "hello world\n");
  yield* fs.writeFileString(pathService.join(dir, "other.txt"), "needle here\n");
  yield* fs.writeFile(pathService.join(dir, "pixel.png"), ONE_PIXEL_PNG);
  return dir;
});

const runBatchInWorkspace = Effect.fn("BatchTest.run")(function* (params: {
  readonly readOnly?: boolean;
  readonly args: Record<string, unknown>;
}) {
  const cwd = yield* createBatchWorkspace();
  const app = yield* acquireTestApp(
    makeConfig(params.readOnly === undefined ? { cwd } : { cwd, readOnly: params.readOnly }),
  );
  const { sessionId } = yield* initializeSession({ handler: app.handler });
  const result = yield* callTool({
    handler: app.handler,
    id: 2,
    name: "batch",
    args: params.args,
    sessionId,
  });
  return { cwd, result };
});

const testSequentialChain = Effect.gen(function* () {
  const { result } = yield* runBatchInWorkspace({
    args: {
      mode: "sequential",
      calls: [
        { id: "create", tool: "write", arguments: { path: "chain.txt", content: "v1\n" } },
        {
          id: "update",
          tool: "edit",
          arguments: { path: "chain.txt", edits: [{ oldText: "v1", newText: "v2" }] },
        },
        { id: "verify", tool: "read", arguments: { path: "chain.txt" } },
      ],
    },
  });
  expect(result.isError).toBe(false);
  const text = firstText(result);
  expect(text).toContain("Batch PASS: 3/3 succeeded");
  expect(text).toContain("[1:create] write — OK");
  expect(text).toContain("[2:update] edit — OK");
  expect(text).toContain("[3:verify] read — OK");
  expect(text).toContain("v2");
});

const testStopOnErrorDefault = Effect.gen(function* () {
  const { cwd, result } = yield* runBatchInWorkspace({
    args: {
      calls: [
        { tool: "read", arguments: { path: "hello.txt" } },
        { tool: "read", arguments: { path: "does-not-exist.txt" } },
        { tool: "write", arguments: { path: "should-not-exist.txt", content: "nope" } },
      ],
    },
  });
  expect(result.isError).toBe(false);
  const text = firstText(result);
  expect(text).toContain("Batch PARTIAL: 1/3 succeeded, 1 failed, 1 skipped");
  expect(text).toContain("[1] read — OK");
  expect(text).toContain("[2] read — FAIL");
  expect(text).toContain("[3] write — SKIPPED");

  const fs = yield* FileSystem.FileSystem;
  const pathService = yield* Path.Path;
  const exists = yield* fs.exists(pathService.join(cwd, "should-not-exist.txt"));
  expect(exists).toBe(false);
});

const testContinueOnError = Effect.gen(function* () {
  const { result } = yield* runBatchInWorkspace({
    args: {
      stopOnError: false,
      calls: [
        { tool: "read", arguments: { path: "missing.txt" } },
        { tool: "read", arguments: { path: "hello.txt" } },
      ],
    },
  });
  const text = firstText(result);
  expect(text).toContain("Batch PARTIAL: 1/2 succeeded, 1 failed");
  expect(text).toContain("[1] read — FAIL");
  expect(text).toContain("[2] read — OK");
  expect(text).toContain("hello world");
});

const testParallelWavesAndBarrier = Effect.gen(function* () {
  const { result } = yield* runBatchInWorkspace({
    args: {
      mode: "parallel",
      calls: [
        { tool: "read", arguments: { path: "hello.txt" } },
        { tool: "read", arguments: { path: "other.txt" } },
        { tool: "write", arguments: { path: "barrier.txt", content: "written-in-barrier" } },
        { tool: "read", arguments: { path: "barrier.txt" } },
      ],
    },
  });
  expect(result.isError).toBe(false);
  const text = firstText(result);
  expect(text).toContain("Batch PASS: 4/4 succeeded");
  expect(text).toContain("written-in-barrier");
});

const testReadOnlyAndRecursionGuard = Effect.gen(function* () {
  const { result } = yield* runBatchInWorkspace({
    readOnly: true,
    args: {
      stopOnError: false,
      calls: [
        { tool: "read", arguments: { path: "hello.txt" } },
        { tool: "write", arguments: { path: "blocked.txt", content: "nope" } },
        {
          tool: "batch",
          arguments: { calls: [{ tool: "read", arguments: { path: "hello.txt" } }] },
        },
      ],
    },
  });
  expect(result.isError).toBe(false);
  const text = firstText(result);
  expect(text).toContain("Batch PARTIAL: 1/3 succeeded, 2 failed");
  expect(text).toContain("Unknown or unavailable tool 'write'");
  expect(text).toContain("Nested 'batch' calls are not allowed.");
});

const testBoundsValidation = Effect.gen(function* () {
  const cwd = yield* createBatchWorkspace();
  const app = yield* acquireTestApp(makeConfig({ cwd, readOnly: true }));
  const { sessionId } = yield* initializeSession({ handler: app.handler });

  const emptyRes = yield* callTool({
    handler: app.handler,
    id: 2,
    name: "batch",
    args: { calls: [] },
    sessionId,
  });
  expect(emptyRes.isError).toBe(true);
  expect(firstText(emptyRes)).toContain("at least 1 call");

  const tooMany = yield* callTool({
    handler: app.handler,
    id: 3,
    name: "batch",
    args: { calls: Arr.makeBy(13, () => ({ tool: "read", arguments: { path: "hello.txt" } })) },
    sessionId,
  });
  expect(tooMany.isError).toBe(true);
  expect(firstText(tooMany)).toContain("at most 12 calls");
});

const testMultimodalCoalescing = Effect.gen(function* () {
  const { result } = yield* runBatchInWorkspace({
    readOnly: true,
    args: {
      mode: "parallel",
      calls: [
        { tool: "read", arguments: { path: "hello.txt" } },
        { tool: "read", arguments: { path: "pixel.png" } },
      ],
    },
  });
  expect(result.isError).toBe(false);
  const textBlocks = Arr.filter(result.content, (b) => b.type === "text");
  const imageBlocks = Arr.filter(result.content, (b) => b.type === "image");
  expect(textBlocks).toHaveLength(1);
  expect(imageBlocks).toHaveLength(1);
  expect(imageBlocks[0]?.mimeType).toBe("image/png");
  expect(textBlocks[0]?.text).toContain("Batch PASS: 2/2 succeeded");
});

layer(NodeServices.layer, { excludeTestServices: true })("MCP batch tool", (it) => {
  it.effect("runs sequential write -> edit -> read chain", () => testSequentialChain);
  it.effect("stops on first error by default in sequential mode", () => testStopOnErrorDefault);
  it.effect("continues past errors when stopOnError=false", () => testContinueOnError);
  it.effect(
    "fans out read-only waves and serializes mutating barriers",
    () => testParallelWavesAndBarrier,
  );
  it.effect(
    "enforces read-only mode and forbids nested batch calls",
    () => testReadOnlyAndRecursionGuard,
  );
  it.effect("rejects empty calls array and >12 calls", () => testBoundsValidation);
  it.effect(
    "coalesces text into one block while preserving image blocks",
    () => testMultimodalCoalescing,
  );
});
