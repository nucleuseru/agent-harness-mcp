import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "@effect/vitest";
import { Layer } from "effect";
import { HttpRouter, HttpServer } from "effect/http";

import { makeMcpRoutesLayer, type ServerConfig } from "../src/mcp/server";

interface JsonRpcResponse {
  readonly jsonrpc: string;
  readonly id: number;
  readonly result?: unknown;
  readonly error?: { readonly code: number; readonly message: string };
}

type WebHandler = (request: Request) => Promise<Response>;

const makeConfig = (cwd: string, readOnly = false): ServerConfig => ({
  cwd,
  host: "127.0.0.1",
  port: 3000,
  path: "/mcp",
  readOnly,
  allowedOrigins: ["https://gemini.google.com"],
});

const createTestApp = (config: ServerConfig) =>
  HttpRouter.toWebHandler(makeMcpRoutesLayer(config).pipe(Layer.provide(HttpServer.layerServices)));

const postMcp = async (
  handler: WebHandler,
  body: unknown,
  options?: { readonly sessionId?: string | null; readonly origin?: string },
): Promise<{ readonly response: Response; readonly json: JsonRpcResponse }> => {
  const headers: Record<string, string> = {
    "content-type": "application/json",
    accept: "application/json, text/event-stream",
    "mcp-protocol-version": "2025-11-25",
  };
  if (typeof options?.sessionId === "string") {
    headers["mcp-session-id"] = options.sessionId;
  }
  if (typeof options?.origin === "string") {
    headers["origin"] = options.origin;
  }

  const response = await handler(
    new Request("http://localhost/mcp", {
      method: "POST",
      headers,
      body: JSON.stringify(body),
    }),
  );
  const text = await response.text();
  const dataLine = text.split("\n").find((line) => line.startsWith("data: "));
  const payload = dataLine === undefined ? text : dataLine.slice("data: ".length);
  const json = JSON.parse(payload) as JsonRpcResponse;
  return { response, json };
};

const initializeSession = async (
  handler: WebHandler,
  origin?: string,
): Promise<{ readonly response: Response; readonly sessionId: string | null }> => {
  const { response } = await postMcp(
    handler,
    {
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: "2025-11-25",
        capabilities: {},
        clientInfo: { name: "test-client", version: "1.0.0" },
      },
    },
    origin === undefined ? undefined : { origin },
  );
  return { response, sessionId: response.headers.get("mcp-session-id") };
};

const callTool = (
  handler: WebHandler,
  id: number,
  name: string,
  args: Record<string, unknown>,
  sessionId: string | null,
) =>
  postMcp(
    handler,
    { jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: args } },
    { sessionId },
  );

let workspaceDir = "";
let outsideDir = "";
let disposeApp: (() => Promise<void>) | undefined;

const setupWorkspace = async () => {
  const base = await fs.mkdtemp(path.join(os.tmpdir(), "gwh-server-"));
  workspaceDir = path.join(base, "workspace");
  outsideDir = path.join(base, "outside");
  await fs.mkdir(workspaceDir, { recursive: true });
  await fs.mkdir(outsideDir, { recursive: true });
  await fs.writeFile(path.join(workspaceDir, "notes.txt"), "alpha\nbeta\ngamma\n", "utf8");
  await fs.writeFile(path.join(outsideDir, "secret.txt"), "top-secret", "utf8");
};

const cleanupWorkspace = async () => {
  if (disposeApp !== undefined) {
    await disposeApp();
    disposeApp = undefined;
  }
  if (workspaceDir !== "") {
    await fs.rm(path.dirname(workspaceDir), { recursive: true, force: true });
  }
};

describe("MCP /health and origin policy", () => {
  beforeEach(setupWorkspace);
  afterEach(cleanupWorkspace);

  it("serves /health endpoint", async () => {
    const app = createTestApp(makeConfig(workspaceDir));
    disposeApp = app.dispose;

    const res = await app.handler(new Request("http://localhost/health"));
    expect(res.status).toBe(200);
    const body = (await res.json()) as { status: string; mode: string; mcpPath: string };
    expect(body.status).toBe("ok");
    expect(body.mode).toBe("read-write");
    expect(body.mcpPath).toBe("/mcp");
  });

  it("enforces allowedOrigins and accepts https://gemini.google.com", async () => {
    const app = createTestApp(makeConfig(workspaceDir, true));
    disposeApp = app.dispose;

    const allowed = await initializeSession(app.handler, "https://gemini.google.com");
    expect(allowed.response.status).toBe(200);

    const blocked = await initializeSession(app.handler, "https://evil.example.com");
    expect(blocked.response.status).toBe(403);
  });
});

describe("MCP tool listing", () => {
  beforeEach(setupWorkspace);
  afterEach(cleanupWorkspace);

  it("lists only read-only tools when readOnly=true", async () => {
    const app = createTestApp(makeConfig(workspaceDir, true));
    disposeApp = app.dispose;

    const { sessionId } = await initializeSession(app.handler);
    const { json } = await postMcp(
      app.handler,
      { jsonrpc: "2.0", id: 2, method: "tools/list" },
      { sessionId },
    );
    const names = (json.result as { tools: ReadonlyArray<{ name: string }> }).tools
      .map((t) => t.name)
      .toSorted();
    expect(names).toEqual(["find", "grep", "ls", "read", "read_many"]);
  });

  it("lists all coding tools when readOnly=false", async () => {
    const app = createTestApp(makeConfig(workspaceDir, false));
    disposeApp = app.dispose;

    const { sessionId } = await initializeSession(app.handler);
    const { json } = await postMcp(
      app.handler,
      { jsonrpc: "2.0", id: 2, method: "tools/list" },
      { sessionId },
    );
    const names = (json.result as { tools: ReadonlyArray<{ name: string }> }).tools
      .map((t) => t.name)
      .toSorted();
    expect(names).toEqual([
      "bash",
      "delete_file",
      "edit",
      "find",
      "grep",
      "ls",
      "move_file",
      "multi_edit",
      "read",
      "read_many",
      "verify",
      "write",
    ]);
  });
});

describe("MCP tool execution", () => {
  beforeEach(setupWorkspace);
  afterEach(cleanupWorkspace);

  it("writes, reads, edits, and runs bash inside workspace", async () => {
    const app = createTestApp(makeConfig(workspaceDir, false));
    disposeApp = app.dispose;
    const { sessionId } = await initializeSession(app.handler);

    const w = await callTool(
      app.handler,
      2,
      "write",
      { path: "a.txt", content: "hi\n" },
      sessionId,
    );
    expect((w.json.result as { isError: boolean }).isError).toBe(false);

    const e = await callTool(
      app.handler,
      3,
      "edit",
      { path: "a.txt", edits: [{ oldText: "hi", newText: "hello mcp" }] },
      sessionId,
    );
    expect((e.json.result as { isError: boolean }).isError).toBe(false);

    const r = await callTool(app.handler, 4, "read", { path: "a.txt" }, sessionId);
    const readRes = r.json.result as { isError: boolean; content: ReadonlyArray<{ text: string }> };
    expect(readRes.isError).toBe(false);
    expect(readRes.content[0]?.text).toContain("hello mcp");

    const b = await callTool(app.handler, 5, "bash", { command: "cat a.txt" }, sessionId);
    const bashRes = b.json.result as { isError: boolean; content: ReadonlyArray<{ text: string }> };
    expect(bashRes.isError).toBe(false);
    expect(bashRes.content[0]?.text).toContain("hello mcp");
  });
});

describe("MCP tool escape prevention", () => {
  beforeEach(setupWorkspace);
  afterEach(cleanupWorkspace);

  it("blocks out-of-workspace file access", async () => {
    const app = createTestApp(makeConfig(workspaceDir, false));
    disposeApp = app.dispose;
    const { sessionId } = await initializeSession(app.handler);

    const escapeResp = await callTool(
      app.handler,
      2,
      "read",
      { path: "../outside/secret.txt" },
      sessionId,
    );
    expect((escapeResp.json.result as { isError: boolean }).isError).toBe(true);
  });
});
