import { NodeServices } from "@effect/platform-node";
import { expect, layer } from "@effect/vitest";
import { Array as Arr, Effect, FileSystem, Order, Path } from "effect";

import {
  acquireTestApp,
  callTool,
  initializeSession,
  makeConfig,
  postMcp,
} from "../helpers/mcp-test-client";

const createServerWorkspace = Effect.fn("ServerTest.setup")(function* () {
  const fs = yield* FileSystem.FileSystem;
  const pathService = yield* Path.Path;
  const base = yield* fs.makeTempDirectoryScoped({ prefix: "gwh-server-" });
  const workspaceDir = pathService.join(base, "workspace");
  const outsideDir = pathService.join(base, "outside");

  yield* fs.makeDirectory(workspaceDir, { recursive: true });
  yield* fs.makeDirectory(outsideDir, { recursive: true });
  yield* fs.writeFileString(pathService.join(workspaceDir, "notes.txt"), "alpha\nbeta\ngamma\n");
  yield* fs.writeFileString(pathService.join(outsideDir, "secret.txt"), "top-secret");

  return { workspaceDir, outsideDir };
});

const listToolNames = Effect.fn("ServerTest.listToolNames")(function* (
  cwd: string,
  readOnly: boolean,
) {
  const app = yield* acquireTestApp(makeConfig({ cwd, readOnly }));
  const { sessionId } = yield* initializeSession({ handler: app.handler });
  const { json } = yield* postMcp({
    handler: app.handler,
    body: { jsonrpc: "2.0", id: 2, method: "tools/list" },
    sessionId,
  });
  const tools = (json.result as { readonly tools: ReadonlyArray<{ readonly name: string }> }).tools;
  return Arr.sort(
    Arr.map(tools, (tool) => tool.name),
    Order.String,
  );
});

layer(NodeServices.layer, { excludeTestServices: true })("MCP /health and origin policy", (it) => {
  it.effect("serves /health endpoint", () =>
    Effect.gen(function* () {
      const { workspaceDir } = yield* createServerWorkspace();
      const app = yield* acquireTestApp(makeConfig({ cwd: workspaceDir }));

      const res = yield* Effect.promise(() => app.handler(new Request("http://localhost/health")));
      expect(res.status).toBe(200);
      const body = (yield* Effect.promise(() => res.json())) as {
        readonly status: string;
        readonly mode: string;
        readonly mcpPath: string;
      };
      expect(body.status).toBe("ok");
      expect(body.mode).toBe("read-write");
      expect(body.mcpPath).toBe("/mcp");
    }),
  );

  it.effect("enforces allowedOrigins and accepts https://gemini.google.com", () =>
    Effect.gen(function* () {
      const { workspaceDir } = yield* createServerWorkspace();
      const app = yield* acquireTestApp(makeConfig({ cwd: workspaceDir, readOnly: true }));

      const allowed = yield* initializeSession({
        handler: app.handler,
        origin: "https://gemini.google.com",
      });
      expect(allowed.response.status).toBe(200);

      const blocked = yield* initializeSession({
        handler: app.handler,
        origin: "https://evil.example.com",
      });
      expect(blocked.response.status).toBe(403);
    }),
  );
});

layer(NodeServices.layer, { excludeTestServices: true })("MCP requireOrigin policy", (it) => {
  it.effect("allows GET /health without Origin and rejects MCP calls missing Origin", () =>
    Effect.gen(function* () {
      const { workspaceDir } = yield* createServerWorkspace();
      const app = yield* acquireTestApp(
        makeConfig({ cwd: workspaceDir, readOnly: true, requireOrigin: true }),
      );

      const health = yield* Effect.promise(() =>
        app.handler(new Request("http://localhost/health")),
      );
      expect(health.status).toBe(200);

      const missingOrigin = yield* Effect.promise(() =>
        app.handler(
          new Request("http://localhost/mcp", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{}}',
          }),
        ),
      );
      expect(missingOrigin.status).toBe(403);

      const validOrigin = yield* initializeSession({
        handler: app.handler,
        origin: "https://gemini.google.com",
      });
      expect(validOrigin.response.status).toBe(200);
    }),
  );
});

layer(NodeServices.layer, { excludeTestServices: true })(
  "MCP v2026_07_28 subscription policy",
  (it) => {
    it.effect("disables v2026_07_28 subscriptions/listen when allowSubscriptions is false", () =>
      Effect.gen(function* () {
        const { workspaceDir } = yield* createServerWorkspace();
        const app = yield* acquireTestApp(makeConfig({ cwd: workspaceDir, readOnly: true }));

        const { json } = yield* postMcp({
          handler: app.handler,
          body: {
            jsonrpc: "2.0",
            id: 1,
            method: "subscriptions/listen",
            params: {
              _meta: {
                "io.modelcontextprotocol/protocolVersion": "2026-07-28",
                "io.modelcontextprotocol/clientCapabilities": {},
              },
              notifications: { toolsListChanged: true },
            },
          },
          protocolVersion: "2026-07-28",
          mcpMethod: "subscriptions/listen",
        });
        expect(json.error?.message).toContain("subscriptions/listen");
      }),
    );
  },
);

const verifyReadOnlyWorkspaceInfo = Effect.fn("ServerTest.readOnlyWorkspaceInfo")(function* (
  workspaceDir: string,
) {
  const app = yield* acquireTestApp(makeConfig({ cwd: workspaceDir, readOnly: true }));
  const { sessionId } = yield* initializeSession({ handler: app.handler });
  const snap = yield* callTool({
    handler: app.handler,
    id: 2,
    name: "workspace_info",
    args: { action: "snapshot" },
    sessionId,
  });
  expect(snap.isError).toBe(false);

  const rejected = yield* postMcp({
    handler: app.handler,
    body: {
      jsonrpc: "2.0",
      id: 3,
      method: "tools/call",
      params: {
        name: "workspace_info",
        arguments: { action: "task_set", goal: "blocked", tasks: [] },
      },
    },
    sessionId,
  });
  const isRejected =
    rejected.json.error !== undefined ||
    (rejected.json.result as { readonly isError?: boolean } | undefined)?.isError === true;
  expect(isRejected).toBe(true);
});

layer(NodeServices.layer, { excludeTestServices: true })("MCP tool listing", (it) => {
  it.effect("lists only read-only tools and restricts workspace_info when readOnly=true", () =>
    Effect.gen(function* () {
      const { workspaceDir } = yield* createServerWorkspace();
      const names = yield* listToolNames(workspaceDir, true);
      expect(names).toEqual([
        "code_intel",
        "find",
        "git_inspect",
        "grep",
        "ls",
        "read",
        "read_many",
        "workspace_info",
      ]);
      yield* verifyReadOnlyWorkspaceInfo(workspaceDir);
    }),
  );

  it.effect("lists all coding tools when readOnly=false", () =>
    Effect.gen(function* () {
      const { workspaceDir } = yield* createServerWorkspace();
      const names = yield* listToolNames(workspaceDir, false);
      expect(names).toEqual([
        "bash",
        "code_intel",
        "delete_file",
        "edit",
        "find",
        "git_inspect",
        "grep",
        "ls",
        "move_file",
        "multi_edit",
        "process_list",
        "process_read",
        "process_start",
        "process_stop",
        "process_write",
        "read",
        "read_many",
        "verify",
        "workspace_checkpoint",
        "workspace_info",
        "write",
      ]);
    }),
  );
});

layer(NodeServices.layer, { excludeTestServices: true })("MCP tool execution", (it) => {
  it.effect("writes, reads, edits, and runs bash inside workspace", () =>
    Effect.gen(function* () {
      const { workspaceDir } = yield* createServerWorkspace();
      const app = yield* acquireTestApp(makeConfig({ cwd: workspaceDir, readOnly: false }));
      const { sessionId } = yield* initializeSession({ handler: app.handler });

      const w = yield* callTool({
        handler: app.handler,
        id: 2,
        name: "write",
        args: { path: "a.txt", content: "hi\n" },
        sessionId,
      });
      expect(w.isError).toBe(false);

      const e = yield* callTool({
        handler: app.handler,
        id: 3,
        name: "edit",
        args: { path: "a.txt", edits: [{ oldText: "hi", newText: "hello mcp" }] },
        sessionId,
      });
      expect(e.isError).toBe(false);

      const r = yield* callTool({
        handler: app.handler,
        id: 4,
        name: "read",
        args: { path: "a.txt" },
        sessionId,
      });
      expect(r.isError).toBe(false);
      expect(r.content[0]?.text).toContain("hello mcp");

      const b = yield* callTool({
        handler: app.handler,
        id: 5,
        name: "bash",
        args: { command: "cat a.txt" },
        sessionId,
      });
      expect(b.isError).toBe(false);
      expect(b.content[0]?.text).toContain("hello mcp");
    }),
  );
});

layer(NodeServices.layer, { excludeTestServices: true })("MCP tool escape prevention", (it) => {
  it.effect("blocks out-of-workspace file access", () =>
    Effect.gen(function* () {
      const { workspaceDir } = yield* createServerWorkspace();
      const app = yield* acquireTestApp(makeConfig({ cwd: workspaceDir, readOnly: false }));
      const { sessionId } = yield* initializeSession({ handler: app.handler });

      const escapeResp = yield* callTool({
        handler: app.handler,
        id: 2,
        name: "read",
        args: { path: "../outside/secret.txt" },
        sessionId,
      });
      expect(escapeResp.isError).toBe(true);
    }),
  );
});
