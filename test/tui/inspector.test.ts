import { NodeServices } from "@effect/platform-node";
import { expect, it, layer } from "@effect/vitest";
import { Array as Arr, Effect, FileSystem, Option, Path, Stream, String as Str } from "effect";

import {
  computeToolDiffStat,
  formatFullToolArgs,
  formatFullToolOutput,
  type HarnessEvent,
  HarnessEventBus,
  summarizeToolOutput,
} from "../../src/mcp/events";
import { stripAnsi } from "../../src/shared/ansi";
import { getMaxScrollOffset, renderTuiFrame } from "../../src/tui/render";
import {
  applyHarnessEvent,
  clearActivity,
  closeInspect,
  makeInitialTuiState,
  scrollTui,
  stepSelection,
  toggleInspect,
} from "../../src/tui/state";
import { extractLastCompleteLine } from "../../src/workspace/bash";
import {
  acquireTestApp,
  callTool,
  initializeSession,
  makeConfig,
} from "../helpers/mcp-test-client";

const makeSampleState = (overrides?: Partial<Parameters<typeof makeInitialTuiState>[0]>) =>
  makeInitialTuiState({
    cwd: "/home/dev/project",
    displayCwd: "~/project",
    gitBranch: Option.some("main"),
    gitDirtyFiles: 0,
    readOnly: false,
    sandbox: false,
    localUrl: "http://127.0.0.1:3000",
    mcpPath: "/",
    tunnel: { status: "disabled" },
    nowMs: 1_000,
    cols: 100,
    rows: 26,
    ...overrides,
  });

it("computes diff stats, bash previews, and full payload formatting", () => {
  expect(
    computeToolDiffStat({ tool: "write", args: { path: "a.ts", content: "one\ntwo\nthree" } }),
  ).toEqual({ added: 3, removed: 0 });
  expect(
    computeToolDiffStat({
      tool: "edit",
      args: {
        path: "a.ts",
        edits: [{ oldText: "a\nb\nc", newText: "a\nB1\nB2\nc" }],
      },
    }),
  ).toEqual({ added: 2, removed: 1 });
  expect(computeToolDiffStat({ tool: "read", args: { path: "a.ts" } })).toBeUndefined();

  expect(
    summarizeToolOutput({
      output: "running tests...\nAssertionError: boom\nCommand exited with code 1\n",
      isError: true,
      tool: "bash",
    }),
  ).toBe("AssertionError: boom [exit 1]");

  expect(formatFullToolArgs({ path: "src/index.ts" })).toContain('"path": "src/index.ts"');
  expect(formatFullToolOutput("\u001B[31merror\u001B[0m")).toBe("error");
});

it("renders git dirty count, live tool progress, diff stats, and batch connectors", () => {
  let state = makeSampleState({ gitDirtyFiles: 3 });

  state = applyHarnessEvent({
    state,
    event: {
      kind: "tool_end",
      id: "call_1",
      tool: "edit",
      argSummary: "src/app.ts",
      durationMs: 14,
      isError: false,
      outputBytes: 96,
      preview: "Successfully applied 1 edit(s)",
      mutated: true,
      sessionPrefix: "sess0001",
      endedAtMs: 1_014,
      batchId: "batch_1",
      diffStat: { added: 4, removed: 2 },
    },
  });
  state = applyHarnessEvent({
    state,
    event: {
      kind: "tool_start",
      id: "call_2",
      tool: "bash",
      argSummary: "pnpm test",
      sessionPrefix: "sess0001",
      startedAtMs: 1_020,
      batchId: "batch_1",
    },
  });
  state = applyHarnessEvent({
    state,
    event: {
      kind: "tool_progress",
      id: "call_2",
      line: "Running 12 test files...",
    },
  });

  const frame = stripAnsi(renderTuiFrame({ ...state, nowMs: 1_400 }));
  expect(frame).toContain("~/project (main *3)");
  expect(frame).toContain("+4 -2");
  expect(frame).toContain("│ ● Edit(src/app.ts)");
  expect(frame).toContain("⎿ Running 12 test files...");
});

it("navigates and renders the inspection drawer within terminal bounds", () => {
  let state = makeSampleState({ cols: 72, rows: 22 });
  state = applyHarnessEvent({
    state,
    event: {
      kind: "tool_end",
      id: "call_1",
      tool: "read",
      argSummary: "README.md",
      durationMs: 8,
      isError: false,
      outputBytes: 120,
      preview: "# Agent Harness",
      mutated: false,
      sessionPrefix: "sess0001",
      endedAtMs: 1_008,
      fullArgs: '{\n  "path": "README.md"\n}',
      fullOutput: "# Agent Harness\nLine 2\nLine 3",
    },
  });
  state = applyHarnessEvent({
    state,
    event: {
      kind: "tool_end",
      id: "call_2",
      tool: "write",
      argSummary: "out.txt",
      durationMs: 12,
      isError: false,
      outputBytes: 42,
      preview: "Successfully wrote 42 bytes",
      mutated: true,
      sessionPrefix: "sess0001",
      endedAtMs: 1_020,
      fullArgs: '{\n  "path": "out.txt",\n  "content": "hello"\n}',
      fullOutput: "Successfully wrote 42 bytes to out.txt.",
      diffStat: { added: 1, removed: 0 },
    },
  });

  state = toggleInspect(state);
  expect(state.inspecting).toBe(true);
  expect(state.selectedIndex).toEqual(Option.some(1));

  const inspectFrame = stripAnsi(renderTuiFrame(state));
  expect(inspectFrame).toContain("[2/2]");
  expect(inspectFrame).toContain("Arguments");
  expect(inspectFrame).toContain("Output");
  expect(inspectFrame).toContain("esc close");

  const lines = Str.split("\n")(inspectFrame);
  expect(lines).toHaveLength(22);
  for (const line of lines) {
    expect(line.length).toBeLessThanOrEqual(72);
  }

  state = stepSelection({ state, delta: -1 });
  expect(state.selectedIndex).toEqual(Option.some(0));
  expect(stripAnsi(renderTuiFrame(state))).toContain("[1/2]");

  state = scrollTui({ state, delta: 2 });
  expect(state.inspectorScrollOffset).toBe(2);

  state = closeInspect(state);
  expect(state.inspecting).toBe(false);

  state = clearActivity(state);
  expect(state.items).toHaveLength(0);
  expect(state.selectedIndex).toEqual(Option.none());
});

it("keeps narrow-width frames within bounds and clamps scroll offsets without dead keypresses", () => {
  let state = makeSampleState({ cols: 44, rows: 20 });
  state = applyHarnessEvent({
    state,
    event: {
      kind: "tool_end",
      id: "call_1",
      tool: "edit",
      argSummary: "src/components/very-long-inspector-filename.ts",
      durationMs: 1_234,
      isError: false,
      outputBytes: 12_345,
      preview: "Successfully applied 3 edit(s)",
      mutated: true,
      sessionPrefix: "sess1234",
      endedAtMs: 2_234,
      diffStat: { added: 120, removed: 45 },
      fullArgs: '{\n  "path": "a.ts"\n}',
      fullOutput: "line1\nline2",
    },
  });

  const feedLines = Str.split("\n")(stripAnsi(renderTuiFrame(state)));
  expect(feedLines).toHaveLength(20);
  for (const line of feedLines) {
    expect(line.length).toBeLessThanOrEqual(44);
  }

  let inspecting = toggleInspect(state);
  const inspectLines = Str.split("\n")(stripAnsi(renderTuiFrame(inspecting)));
  expect(inspectLines).toHaveLength(20);
  for (const line of inspectLines) {
    expect(line.length).toBeLessThanOrEqual(44);
  }

  // Scrolling past maxOffset stays clamped so reversing direction responds immediately.
  const maxOffset = getMaxScrollOffset(inspecting);
  expect(maxOffset).toBe(0);
  for (let i = 0; i < 10; i += 1) {
    inspecting = scrollTui({
      state: inspecting,
      delta: 1,
      maxOffset: getMaxScrollOffset(inspecting),
    });
  }
  expect(inspecting.inspectorScrollOffset).toBe(0);

  // Handles bare \r progress updates and bounds carry-over buffer for newline-free output.
  const crResult = extractLastCompleteLine({
    buffer: "",
    chunkText: "progress 10%\rprogress 50%\rpartial",
  });
  expect(crResult.latestLine).toBe("progress 50%");
  expect(crResult.nextBuffer).toBe("partial");

  const hugeChunk = Str.repeat(10_000)("x");
  const bounded = extractLastCompleteLine({ buffer: "", chunkText: hugeChunk });
  expect(bounded.latestLine).toBeUndefined();
  expect(bounded.nextBuffer.length).toBeLessThanOrEqual(4_096);
});

layer(NodeServices.layer, { excludeTestServices: true })(
  "HarnessEventBus rich tool telemetry integration",
  (itEffect) => {
    itEffect.effect("emits batchId, diffStat, full payloads, and live bash tool_progress", () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const pathService = yield* Path.Path;
        const workspaceDir = yield* fs.makeTempDirectoryScoped({ prefix: "gwh-tui-rich-" });
        yield* fs.writeFileString(pathService.join(workspaceDir, "note.txt"), "alpha\nbeta\n");

        const eventBus = yield* HarnessEventBus.make;
        const collected: Array<HarnessEvent> = [];
        yield* eventBus.events.pipe(
          Stream.runForEach((ev) =>
            Effect.sync(() => {
              collected.push(ev);
            }),
          ),
          Effect.forkScoped,
        );
        yield* Effect.yieldNow;

        const app = yield* acquireTestApp({
          ...makeConfig({ cwd: workspaceDir, readOnly: false }),
          eventBus,
        });
        const { sessionId } = yield* initializeSession({ handler: app.handler });

        const batchRes = yield* callTool({
          handler: app.handler,
          id: 2,
          name: "batch",
          args: {
            mode: "sequential",
            calls: [
              {
                tool: "edit",
                arguments: {
                  path: "note.txt",
                  edits: [{ oldText: "beta", newText: "beta-1\nbeta-2" }],
                },
              },
              {
                tool: "bash",
                arguments: { command: "printf 'step-1\\nstep-2\\n'" },
              },
            ],
          },
          sessionId,
        });
        expect(batchRes.isError).toBe(false);
        yield* Effect.yieldNow;

        const ends = Arr.filter(collected, (e) => e.kind === "tool_end");
        const progress = Arr.filter(collected, (e) => e.kind === "tool_progress");
        const editEnd = Arr.findFirst(ends, (e) => e.tool === "edit");
        const bashEnd = Arr.findFirst(ends, (e) => e.tool === "bash");

        expect(Option.isSome(editEnd)).toBe(true);
        expect(Option.isSome(bashEnd)).toBe(true);
        if (Option.isSome(editEnd) && Option.isSome(bashEnd)) {
          expect(editEnd.value.batchId).toBeDefined();
          expect(editEnd.value.batchId).toBe(bashEnd.value.batchId);
          expect(editEnd.value.diffStat).toEqual({ added: 2, removed: 1 });
          expect(editEnd.value.fullArgs).toContain("note.txt");
          expect(bashEnd.value.fullOutput).toContain("step-2");
          expect(bashEnd.value.preview).toBe("step-2");
        }
        expect(progress.length).toBeGreaterThanOrEqual(1);
        expect(Arr.some(progress, (p) => p.line === "step-1" || p.line === "step-2")).toBe(true);
      }),
    );
  },
);

layer(NodeServices.layer, { excludeTestServices: true })(
  "HarnessEventBus live progress redaction",
  (itEffect) => {
    itEffect.effect("redacts secrets in live bash tool_progress events", () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const workspaceDir = yield* fs.makeTempDirectoryScoped({ prefix: "gwh-tui-secret-" });
        const eventBus = yield* HarnessEventBus.make;
        const collected: Array<HarnessEvent> = [];
        yield* eventBus.events.pipe(
          Stream.runForEach((ev) =>
            Effect.sync(() => {
              collected.push(ev);
            }),
          ),
          Effect.forkScoped,
        );
        yield* Effect.yieldNow;

        const app = yield* acquireTestApp({
          ...makeConfig({ cwd: workspaceDir, readOnly: false }),
          eventBus,
        });
        const { sessionId } = yield* initializeSession({ handler: app.handler });

        const secretToken = "sk-liveSecretTokenValue1234567890";
        const secretRes = yield* callTool({
          handler: app.handler,
          id: 2,
          name: "bash",
          args: { command: `printf 'token=${secretToken}\\r'` },
          sessionId,
        });
        expect(secretRes.isError).toBe(false);
        yield* Effect.yieldNow;

        const allProgress = Arr.filter(collected, (e) => e.kind === "tool_progress");
        expect(Arr.some(allProgress, (p) => Str.includes(secretToken)(p.line))).toBe(false);
        expect(Arr.some(allProgress, (p) => Str.includes("[REDACTED]")(p.line))).toBe(true);
      }),
    );
  },
);
