import { NodeServices } from "@effect/platform-node";
import { expect, it, layer } from "@effect/vitest";
import { Array as Arr, Effect, FileSystem, Option, Path, Stream, String as Str } from "effect";

import {
  type HarnessEvent,
  HarnessEventBus,
  summarizeToolArgs,
  summarizeToolOutput,
} from "../../src/mcp/events";
import { stripAnsi } from "../../src/shared/ansi";
import { renderTuiFrame } from "../../src/tui/render";
import {
  applyHarnessEvent,
  copyableMcpUrl,
  formatBytes,
  formatDurationMs,
  makeInitialTuiState,
} from "../../src/tui/state";
import { buildTunnelMcpUrl, extractNgrokUrl, extractTryCloudflareUrl } from "../../src/tui/tunnel";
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
    readOnly: false,
    sandbox: false,
    localUrl: "http://127.0.0.1:3000",
    mcpPath: "/",
    tunnel: { status: "starting" },
    nowMs: 1_000,
    cols: 100,
    rows: 28,
    ...overrides,
  });

it("extracts trycloudflare.com URLs from cloudflared output lines", () => {
  const boxLine =
    "2026-12-12T19:00:00Z INF |  https://bright-otter-42.trycloudflare.com                    |";
  expect(extractTryCloudflareUrl(boxLine)).toEqual(
    Option.some("https://bright-otter-42.trycloudflare.com"),
  );
  expect(extractTryCloudflareUrl("INF Starting tunnel")).toEqual(Option.none());
  expect(
    buildTunnelMcpUrl({
      baseUrl: "https://bright-otter-42.trycloudflare.com",
      mcpPath: "/",
    }),
  ).toBe("https://bright-otter-42.trycloudflare.com");
  expect(
    buildTunnelMcpUrl({
      baseUrl: "https://bright-otter-42.trycloudflare.com",
      mcpPath: "/mcp-abc123",
    }),
  ).toBe("https://bright-otter-42.trycloudflare.com/mcp-abc123");
});

it("extracts ngrok URLs from logfmt output lines and renders ngrok starting state", () => {
  const freeLine =
    't=2026-12-14T17:55:00+0100 lvl=info msg="started tunnel" obj=tunnels name=command_line addr=http://127.0.0.1:43210 url=https://a1b2-34-56-78.ngrok-free.app';
  expect(extractNgrokUrl(freeLine)).toEqual(Option.some("https://a1b2-34-56-78.ngrok-free.app"));

  const customDomainLine =
    't=2026-12-14T17:55:00+0100 lvl=info msg="started tunnel" obj=tunnels name=command_line addr=http://127.0.0.1:43210 url=https://mcp.example.com';
  expect(extractNgrokUrl(customDomainLine)).toEqual(Option.some("https://mcp.example.com"));

  expect(extractNgrokUrl('t=2026-12-14 lvl=info msg="client session established"')).toEqual(
    Option.none(),
  );

  const startingFrame = stripAnsi(
    renderTuiFrame(makeSampleState({ tunnel: { status: "starting", provider: "ngrok" } })),
  );
  expect(startingFrame).toContain("Starting ngrok tunnel…");
  expect(startingFrame).toContain("Waiting for ngrok tunnel URL…");
});

it("summarizes tool arguments and outputs cleanly", () => {
  expect(summarizeToolArgs({ path: "src/index.ts" })).toBe("src/index.ts");
  expect(summarizeToolArgs({ command: "pnpm   test" })).toBe("pnpm test");
  expect(summarizeToolArgs({ calls: [{ tool: "read" }, { tool: "edit" }] })).toBe(
    "2 calls: read, edit",
  );
  expect(summarizeToolArgs(null)).toBe("");

  expect(summarizeToolOutput({ output: "\n  hello   world\nsecond line", isError: false })).toBe(
    "hello world",
  );
  expect(summarizeToolOutput({ output: "   ", isError: true })).toBe("Failed with empty output");
  expect(formatDurationMs(42)).toBe("42ms");
  expect(formatDurationMs(1460)).toBe("1.5s");
  expect(formatBytes(512)).toBe("512B");
  expect(formatBytes(2048)).toBe("2.0KB");
});

it("updates TuiState cleanly across tool_start, tool_end, and log_event", () => {
  let state = makeSampleState({
    tunnel: {
      status: "ready",
      baseUrl: "https://calm-fox.trycloudflare.com",
      mcpUrl: "https://calm-fox.trycloudflare.com",
    },
  });
  expect(copyableMcpUrl(state)).toBe("https://calm-fox.trycloudflare.com");

  state = applyHarnessEvent({
    state,
    event: {
      kind: "tool_start",
      id: "call_1",
      tool: "edit",
      argSummary: "src/index.ts",
      sessionPrefix: "abcd1234",
      startedAtMs: 1_000,
    },
  });
  expect(state.activeTools).toHaveLength(1);
  expect(state.activeSession).toEqual(Option.some("abcd1234"));

  state = applyHarnessEvent({
    state,
    event: {
      kind: "tool_end",
      id: "call_1",
      tool: "edit",
      argSummary: "src/index.ts",
      durationMs: 18,
      isError: false,
      outputBytes: 120,
      preview: "Successfully replaced 1 block(s)",
      mutated: true,
      sessionPrefix: "abcd1234",
      endedAtMs: 1_018,
    },
  });
  expect(state.activeTools).toHaveLength(0);
  expect(state.items).toHaveLength(1);
  expect(state.stats).toEqual({
    totalCalls: 1,
    errorCount: 0,
    editedCount: 1,
    commandCount: 0,
  });

  state = applyHarnessEvent({
    state,
    event: {
      kind: "tool_end",
      id: "call_2",
      tool: "bash",
      argSummary: "pnpm test",
      durationMs: 42,
      isError: false,
      outputBytes: 256,
      preview: "43 passed",
      mutated: true,
      sessionPrefix: "abcd1234",
      endedAtMs: 1_060,
    },
  });
  expect(state.stats).toEqual({
    totalCalls: 2,
    errorCount: 0,
    editedCount: 1,
    commandCount: 1,
  });

  const footerFrame = stripAnsi(renderTuiFrame(state));
  expect(footerFrame).toContain("2 tools · 1 edit · 1 command");
});

it("ignores batch tool_start and tool_end events in TuiState while preserving session updates", () => {
  let state = makeSampleState();

  state = applyHarnessEvent({
    state,
    event: {
      kind: "tool_start",
      id: "call_batch",
      tool: "batch",
      argSummary: "2 calls: read, ls",
      sessionPrefix: "efgh5678",
      startedAtMs: 1_020,
    },
  });
  expect(state.activeTools).toHaveLength(0);
  expect(state.activeSession).toEqual(Option.some("efgh5678"));

  state = applyHarnessEvent({
    state,
    event: {
      kind: "tool_end",
      id: "call_batch",
      tool: "batch",
      argSummary: "2 calls: read, ls",
      durationMs: 25,
      isError: false,
      outputBytes: 300,
      preview: "Batch PASS: 2/2 succeeded (25ms)",
      mutated: false,
      sessionPrefix: "efgh5678",
      endedAtMs: 1_045,
    },
  });
  expect(state.items).toHaveLength(0);
  expect(state.stats.totalCalls).toBe(0);
});

it("renders TUI frame with header, activity timeline, and no input box", () => {
  let state = makeSampleState({
    tunnel: {
      status: "ready",
      baseUrl: "https://calm-fox.trycloudflare.com",
      mcpUrl: "https://calm-fox.trycloudflare.com",
    },
  });
  const emptyFrame = stripAnsi(renderTuiFrame(state));
  expect(emptyFrame).not.toContain("✳");
  expect(emptyFrame).toContain("Agent Harness MCP");
  expect(emptyFrame).toContain("READ-WRITE");
  expect(emptyFrame).toContain("~/project (main)");
  expect(emptyFrame).toContain("https://calm-fox.trycloudflare.com");
  expect(emptyFrame).toContain("Ready for MCP session");
  expect(emptyFrame).toContain("q quit");

  state = applyHarnessEvent({
    state,
    event: {
      kind: "tool_end",
      id: "call_1",
      tool: "read",
      argSummary: "src/index.ts",
      durationMs: 12,
      isError: false,
      outputBytes: 4200,
      preview: "import { NodeRuntime } from '@effect/platform-node';",
      mutated: false,
      sessionPrefix: "sess0001",
      endedAtMs: 1_012,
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
      startedAtMs: 1_050,
    },
  });
  const activeFrame = stripAnsi(renderTuiFrame({ ...state, nowMs: 1_650 }));
  expect(activeFrame).toContain("Read(src/index.ts)");
  expect(activeFrame).toContain("⎿ import { NodeRuntime }");
  expect(activeFrame).toContain("Bash(pnpm test)");
  expect(activeFrame).toContain("Running Bash…");
});

it("keeps every rendered line within terminal width and exact row height", () => {
  for (const cols of [50, 80, 120]) {
    const state = makeSampleState({
      cols,
      rows: 24,
      tunnel: {
        status: "ready",
        baseUrl: "https://calm-fox.trycloudflare.com",
        mcpUrl: "https://calm-fox.trycloudflare.com",
      },
    });
    const lines = Str.split("\n")(stripAnsi(renderTuiFrame(state)));
    expect(lines).toHaveLength(24);
    for (const line of lines) {
      expect(line.length).toBeLessThanOrEqual(cols);
    }
  }
});

layer(NodeServices.layer, { excludeTestServices: true })(
  "HarnessEventBus MCP integration",
  (itEffect) => {
    itEffect.effect("streams tool_start and tool_end events when MCP tools execute", () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const pathService = yield* Path.Path;
        const workspaceDir = yield* fs.makeTempDirectoryScoped({ prefix: "gwh-tui-bus-" });
        yield* fs.writeFileString(pathService.join(workspaceDir, "hello.txt"), "hello tui\n");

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
        const result = yield* callTool({
          handler: app.handler,
          id: 2,
          name: "read",
          args: { path: "hello.txt" },
          sessionId,
        });
        expect(result.isError).toBe(false);
        yield* Effect.yieldNow;

        const starts = Arr.filter(collected, (e) => e.kind === "tool_start");
        const ends = Arr.filter(collected, (e) => e.kind === "tool_end");
        expect(starts.length).toBeGreaterThanOrEqual(1);
        expect(starts[0]?.tool).toBe("read");
        expect(starts[0]?.argSummary).toBe("hello.txt");
        expect(ends.length).toBeGreaterThanOrEqual(1);
        expect(ends[0]?.tool).toBe("read");
        expect(ends[0]?.isError).toBe(false);

        const batchResult = yield* callTool({
          handler: app.handler,
          id: 3,
          name: "batch",
          args: {
            mode: "parallel",
            calls: [
              { tool: "read", arguments: { path: "hello.txt" } },
              { tool: "bash", arguments: { command: "echo hi" } },
            ],
          },
          sessionId,
        });
        expect(batchResult.isError).toBe(false);
        yield* Effect.yieldNow;

        const toolEvents = Arr.filter(
          collected,
          (e) => e.kind === "tool_start" || e.kind === "tool_end",
        );
        expect(Arr.some(toolEvents, (e) => e.tool === "batch")).toBe(false);
        expect(Arr.some(toolEvents, (e) => e.tool === "bash")).toBe(true);
      }),
    );
  },
);
