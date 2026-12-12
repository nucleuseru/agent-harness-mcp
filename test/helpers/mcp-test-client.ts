import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";

import { Layer } from "effect";
import { HttpRouter, HttpServer } from "effect/http";

import { makeMcpRoutesLayer, type ServerConfig } from "../../src/mcp/server";

export interface McpContentBlock {
  readonly type: string;
  readonly text?: string;
  readonly data?: string;
  readonly mimeType?: string;
}

export interface ToolCallResultPayload {
  readonly isError: boolean;
  readonly content: ReadonlyArray<McpContentBlock>;
}

interface JsonRpcResponse {
  readonly jsonrpc: string;
  readonly id: number;
  readonly result?: unknown;
  readonly error?: { readonly code: number; readonly message: string };
}

export type WebHandler = (request: Request) => Promise<Response>;

const ONE_PIXEL_PNG_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";

export const makeConfig = (cwd: string, readOnly = false): ServerConfig => ({
  cwd,
  host: "127.0.0.1",
  port: 3000,
  path: "/mcp",
  readOnly,
  allowedOrigins: ["https://gemini.google.com"],
});

export const createTestApp = (config: ServerConfig) =>
  HttpRouter.toWebHandler(makeMcpRoutesLayer(config).pipe(Layer.provide(HttpServer.layerServices)));

export const postMcp = async (
  handler: WebHandler,
  body: unknown,
  sessionId?: string | null,
): Promise<{ readonly response: Response; readonly json: JsonRpcResponse }> => {
  const headers: Record<string, string> = {
    "content-type": "application/json",
    accept: "application/json, text/event-stream",
    "mcp-protocol-version": "2025-11-25",
  };
  if (typeof sessionId === "string") {
    headers["mcp-session-id"] = sessionId;
  }

  const response = await handler(
    new Request("http://localhost/mcp", { method: "POST", headers, body: JSON.stringify(body) }),
  );
  const text = await response.text();
  const dataLine = text.split("\n").find((line) => line.startsWith("data: "));
  const payload = dataLine === undefined ? text : dataLine.slice("data: ".length);
  return { response, json: JSON.parse(payload) as JsonRpcResponse };
};

export const initializeSession = async (handler: WebHandler) => {
  const { response, json } = await postMcp(handler, {
    jsonrpc: "2.0",
    id: 1,
    method: "initialize",
    params: {
      protocolVersion: "2025-11-25",
      capabilities: {},
      clientInfo: { name: "test-client", version: "1.0.0" },
    },
  });
  return {
    sessionId: response.headers.get("mcp-session-id"),
    instructions: (json.result as { instructions?: string }).instructions ?? "",
  };
};

export const callTool = async (
  handler: WebHandler,
  id: number,
  name: string,
  args: Record<string, unknown>,
  sessionId: string | null,
): Promise<ToolCallResultPayload> => {
  const { json } = await postMcp(
    handler,
    { jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: args } },
    sessionId,
  );
  return json.result as ToolCallResultPayload;
};

export const createPhase1Fixture = async () => {
  const base = await fs.mkdtemp(path.join(os.tmpdir(), "gwh-phase1-"));
  const workspaceDir = path.join(base, "workspace");
  const outsideDir = path.join(base, "outside");
  await fs.mkdir(path.join(workspaceDir, ".agents", "skills", "demo-skill"), { recursive: true });
  await fs.mkdir(outsideDir, { recursive: true });
  await fs.writeFile(path.join(workspaceDir, "AGENTS.md"), "Follow strict Effect patterns.\n");
  await fs.writeFile(
    path.join(workspaceDir, ".agents", "skills", "demo-skill", "SKILL.md"),
    "---\nname: demo-skill\ndescription: Demo skill description\n---\n# Demo\n",
  );
  await fs.writeFile(
    path.join(workspaceDir, "package.json"),
    JSON.stringify({
      name: "demo-workspace",
      packageManager: "pnpm@10.0.0",
      scripts: { lint: "node -e \"console.log('lint ok')\"", test: 'node -e "process.exit(1)"' },
    }),
  );
  await fs.writeFile(path.join(workspaceDir, "a.txt"), "one\ntwo\nthree\n");
  await fs.writeFile(path.join(workspaceDir, "b.txt"), "hello world\n");
  await fs.writeFile(
    path.join(workspaceDir, "pixel.png"),
    Buffer.from(ONE_PIXEL_PNG_BASE64, "base64"),
  );
  await fs.writeFile(path.join(outsideDir, "secret.txt"), "outside-secret\n");
  await fs.symlink(path.join(outsideDir, "secret.txt"), path.join(workspaceDir, "leak.txt"));
  return { base, workspaceDir, outsideDir };
};
