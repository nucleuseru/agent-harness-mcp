import { NodeServices } from "@effect/platform-node";
import { describe, expect, it, layer } from "@effect/vitest";
import { Array as Arr, Effect, FileSystem, Path } from "effect";

import { ProcessOutputBuffer } from "../../src/process/buffer";
import {
  acquireTestApp,
  callTool,
  initializeSession,
  makeConfig,
} from "../helpers/mcp-test-client";

const createProcessWorkspace = Effect.fn("ProcessManagerTest.setup")(function* () {
  const fs = yield* FileSystem.FileSystem;
  const pathService = yield* Path.Path;
  const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "gwh-proc-" });
  const workspaceDir = pathService.join(baseDir, "workspace");

  yield* fs.makeDirectory(pathService.join(workspaceDir, "sub"), { recursive: true });
  yield* fs.makeDirectory(pathService.join(baseDir, "outside"), { recursive: true });
  return { baseDir, workspaceDir };
});

const isPidAlive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

const extractNumber = (text: string, pattern: RegExp): number => {
  const match = pattern.exec(text);
  expect(match).not.toBeNull();
  return Number(match?.[1]);
};

describe("ProcessOutputBuffer ring buffer", () => {
  it("tracks monotonic cursors, evicts oldest lines, and supports tailLines", () => {
    const buffer = new ProcessOutputBuffer({ maxEntries: 3, maxBytes: 1024 });
    buffer.append("stdout", "l1\nl2\n");
    buffer.append("stderr", "l3\nl4\nl5\n");

    const fromZero = buffer.read({ cursor: 0 });
    expect(fromZero.droppedEntries).toBe(2);
    expect(fromZero.nextCursor).toBe(5);
    expect(Arr.map(fromZero.entries, (entry) => entry.text)).toEqual(["l3", "l4", "l5"]);

    const tailed = buffer.read({ cursor: 0, tailLines: 2 });
    expect(Arr.map(tailed.entries, (entry) => entry.text)).toEqual(["l4", "l5"]);
    expect(buffer.matchesPattern(/l4/u)).toBe(true);
    expect(buffer.matchesPattern(/l1/u)).toBe(false);
  });

  it("assembles split chunks, strips ANSI SGR/OSC codes, and collapses carriage returns", () => {
    const buffer = new ProcessOutputBuffer({ maxEntries: 10, maxBytes: 1024 });
    buffer.append("stdout", "\u001B[32mREADY_");
    buffer.append("stdout", "PORT:\u001B[1m5173\u001B[0m\n");
    buffer.append("stdout", "10%\r50%\r\u001B]0;title\u0007100% done\n");
    buffer.append("stderr", "partial");

    expect(buffer.matchesPattern(/^READY_PORT:5173$/u)).toBe(true);
    expect(buffer.matchesPattern(/^partial$/u)).toBe(true);

    const slice = buffer.read({ cursor: 0 });
    expect(Arr.map(slice.entries, (entry) => entry.text)).toEqual([
      "READY_PORT:5173",
      "100% done",
      "partial",
    ]);
    expect(slice.nextCursor).toBe(2);
    buffer.flush();
    expect(buffer.nextCursor).toBe(3);
  });
});

layer(NodeServices.layer, { excludeTestServices: true })(
  "Phase 2: process_start readyPattern, process_list, and process_stop",
  (scopedIt) => {
    scopedIt.effect("starts a long-lived server with readyPattern and stops it cleanly", () =>
      Effect.gen(function* () {
        const { workspaceDir } = yield* createProcessWorkspace();
        const app = yield* acquireTestApp(makeConfig({ cwd: workspaceDir }));
        const { sessionId } = yield* initializeSession({ handler: app.handler });

        const serverCmd =
          "node -e \"const http=require('node:http'); const s=http.createServer((_,r)=>r.end('ok')); s.listen(0, ()=>console.log('READY_PORT:' + s.address().port));\"";
        const started = yield* callTool({
          handler: app.handler,
          id: 2,
          name: "process_start",
          args: { command: serverCmd, readyPattern: "READY_PORT:\\d+", readyTimeoutMs: 5000 },
          sessionId,
        });
        expect(started.isError).toBe(false);
        const startText = started.content[0]?.text ?? "";
        expect(startText).toContain("Started process proc_1");
        expect(startText).toContain("status: running");
        expect(startText).toContain("readyPattern: matched");

        const listed = yield* callTool({
          handler: app.handler,
          id: 3,
          name: "process_list",
          args: {},
          sessionId,
        });
        expect(listed.isError).toBe(false);
        expect(listed.content[0]?.text).toContain("proc_1 | running");

        const stopped = yield* callTool({
          handler: app.handler,
          id: 4,
          name: "process_stop",
          args: { id: "proc_1" },
          sessionId,
        });
        expect(stopped.isError).toBe(false);
        expect(stopped.content[0]?.text).toContain("Stopped process proc_1");
        expect(stopped.content[0]?.text).toContain("exited");
      }),
    );
  },
);

layer(NodeServices.layer, { excludeTestServices: true })(
  "Phase 2: interactive process_write and incremental process_read",
  (scopedIt) => {
    scopedIt.effect("writes to stdin and reads incremental output without duplicates", () =>
      Effect.gen(function* () {
        const { workspaceDir } = yield* createProcessWorkspace();
        const app = yield* acquireTestApp(makeConfig({ cwd: workspaceDir }));
        const { sessionId } = yield* initializeSession({ handler: app.handler });

        const replCmd =
          "node -e \"console.log('BOOT'); process.stdin.setEncoding('utf8'); process.stdin.on('data', (d)=>{ for (const l of d.trim().split(/\\r?\\n/)) console.log('ECHO:' + l); });\"";
        const started = yield* callTool({
          handler: app.handler,
          id: 2,
          name: "process_start",
          args: { command: replCmd, readyPattern: "BOOT", readyTimeoutMs: 5000 },
          sessionId,
        });
        expect(started.isError).toBe(false);
        const cursor1 = extractNumber(started.content[0]?.text ?? "", /cursor: (\d+)/u);

        const wrote = yield* callTool({
          handler: app.handler,
          id: 3,
          name: "process_write",
          args: { id: "proc_1", input: "hello-phase2", waitMs: 2000 },
          sessionId,
        });
        expect(wrote.isError).toBe(false);
        const writeText = wrote.content[0]?.text ?? "";
        expect(writeText).toContain("ECHO:hello-phase2");
        expect(writeText).not.toContain("BOOT");
        const cursor2 = extractNumber(writeText, /nextCursor: (\d+)/u);
        expect(cursor2).toBeGreaterThan(cursor1);

        const readEmpty = yield* callTool({
          handler: app.handler,
          id: 4,
          name: "process_read",
          args: { id: "proc_1", cursor: cursor2 },
          sessionId,
        });
        expect(readEmpty.isError).toBe(false);
        expect(readEmpty.content[0]?.text).toContain("Output: (none)");
      }),
    );
  },
);

layer(NodeServices.layer, { excludeTestServices: true })(
  "Phase 2.5: chunked ANSI readyPattern and closeStdin EOF",
  (scopedIt) => {
    scopedIt.effect("matches chunked ANSI readyPattern and supports closeStdin EOF", () =>
      Effect.gen(function* () {
        const { workspaceDir } = yield* createProcessWorkspace();
        const app = yield* acquireTestApp(makeConfig({ cwd: workspaceDir }));
        const { sessionId } = yield* initializeSession({ handler: app.handler });

        const chunkedCmd =
          "node -e \"process.stdout.write('\\x1b[32mREADY_'); setTimeout(() => { process.stdout.write('PORT:4242\\x1b[0m\\n'); }, 40); let buf=''; process.stdin.setEncoding('utf8'); process.stdin.on('data', d => { buf += d; }); process.stdin.on('end', () => { console.log('EOF:' + buf.trim()); });\"";
        const started = yield* callTool({
          handler: app.handler,
          id: 2,
          name: "process_start",
          args: { command: chunkedCmd, readyPattern: "^READY_PORT:4242$", readyTimeoutMs: 5000 },
          sessionId,
        });
        expect(started.isError).toBe(false);
        const startText = started.content[0]?.text ?? "";
        expect(startText).toContain("readyPattern: matched");
        expect(startText).toContain("READY_PORT:4242");

        const wrote = yield* callTool({
          handler: app.handler,
          id: 3,
          name: "process_write",
          args: { id: "proc_1", input: "final-payload", closeStdin: true, waitMs: 2000 },
          sessionId,
        });
        expect(wrote.isError).toBe(false);
        const writeText = wrote.content[0]?.text ?? "";
        expect(writeText).toContain("stdin: closed");
        expect(writeText).toContain("EOF:final-payload");
        expect(writeText).toContain("exited (code 0)");
      }),
    );
  },
);

layer(NodeServices.layer, { excludeTestServices: true })(
  "Phase 2: cwd confinement and teardown cleanup",
  (scopedIt) => {
    scopedIt.effect("rejects escaping cwd paths", () =>
      Effect.gen(function* () {
        const { workspaceDir } = yield* createProcessWorkspace();
        const app = yield* acquireTestApp(makeConfig({ cwd: workspaceDir }));
        const { sessionId } = yield* initializeSession({ handler: app.handler });

        const escaped = yield* callTool({
          handler: app.handler,
          id: 2,
          name: "process_start",
          args: { command: "echo nope", cwd: "../outside" },
          sessionId,
        });
        expect(escaped.isError).toBe(true);
      }),
    );

    scopedIt.effect("terminates running child processes when the app scope is disposed", () =>
      Effect.gen(function* () {
        const { workspaceDir } = yield* createProcessWorkspace();

        const childPid = yield* Effect.scoped(
          Effect.gen(function* () {
            const app = yield* acquireTestApp(makeConfig({ cwd: workspaceDir }));
            const { sessionId } = yield* initializeSession({ handler: app.handler });

            const started = yield* callTool({
              handler: app.handler,
              id: 2,
              name: "process_start",
              args: {
                command:
                  "node -e \"console.log('ALIVE:' + process.pid); setInterval(() => {}, 10000);\"",
                readyPattern: "ALIVE:\\d+",
                readyTimeoutMs: 5000,
              },
              sessionId,
            });
            expect(started.isError).toBe(false);
            const pid = extractNumber(started.content[0]?.text ?? "", /ALIVE:(\d+)/u);
            expect(isPidAlive(pid)).toBe(true);
            return pid;
          }),
        );

        expect(isPidAlive(childPid)).toBe(false);
      }),
    );
  },
);
