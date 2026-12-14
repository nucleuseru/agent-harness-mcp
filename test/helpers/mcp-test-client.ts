import {
  Array as Arr,
  Effect,
  FileSystem,
  Layer,
  Option,
  Path,
  Predicate,
  Schema,
  String as Str,
} from "effect";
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

export interface JsonRpcResponse {
  readonly jsonrpc: string;
  readonly id: number;
  readonly result?: unknown;
  readonly error?: { readonly code: number; readonly message: string };
}

export type WebHandler = (request: Request) => Promise<Response>;

const UnknownFromJsonString = Schema.fromJsonString(Schema.Unknown);

const ONE_PIXEL_PNG_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";

export const makeConfig = (params: {
  readonly cwd: string;
  readonly readOnly?: boolean;
  readonly requireOrigin?: boolean;
}): ServerConfig => ({
  cwd: params.cwd,
  host: "127.0.0.1",
  port: 3000,
  path: "/mcp",
  readOnly: params.readOnly ?? false,
  allowedOrigins: ["https://gemini.google.com"],
  requireOrigin: params.requireOrigin,
});

/** @stability unstable */
export const acquireTestApp = (config: ServerConfig) =>
  Effect.acquireRelease(
    Effect.sync(() =>
      HttpRouter.toWebHandler(
        makeMcpRoutesLayer(config).pipe(Layer.provide(HttpServer.layerServices)),
      ),
    ),
    (app) => Effect.promise(() => app.dispose()),
  );

export const postMcp = Effect.fn("McpTestClient.postMcp")(function* (params: {
  readonly handler: WebHandler;
  readonly body: unknown;
  readonly sessionId?: string | null;
  readonly origin?: string;
  readonly protocolVersion?: string;
  readonly mcpMethod?: string;
}) {
  const headers: Record<string, string> = {
    "content-type": "application/json",
    accept: "application/json, text/event-stream",
    "mcp-protocol-version": params.protocolVersion ?? "2025-11-25",
  };
  if (Predicate.isString(params.sessionId)) {
    headers["mcp-session-id"] = params.sessionId;
  }
  if (Predicate.isString(params.origin)) {
    headers["origin"] = params.origin;
  }
  if (Predicate.isString(params.mcpMethod)) {
    headers["mcp-method"] = params.mcpMethod;
  }

  const encodedBody = yield* Schema.encodeEffect(UnknownFromJsonString)(params.body);
  const response = yield* Effect.promise(() =>
    params.handler(
      new Request("http://localhost/mcp", { method: "POST", headers, body: encodedBody }),
    ),
  );
  const text = yield* Effect.promise(() => response.text());
  const dataLine = Arr.findFirst(Str.split("\n")(text), Str.startsWith("data: "));
  const payload = Option.match(dataLine, {
    onNone: () => text,
    onSome: (line) => Str.slice("data: ".length)(line),
  });
  const parsed = yield* Schema.decodeEffect(UnknownFromJsonString)(payload);
  return { response, json: parsed as JsonRpcResponse };
});

export const initializeSession = Effect.fn("McpTestClient.initializeSession")(function* (params: {
  readonly handler: WebHandler;
  readonly origin?: string;
}) {
  const { response, json } = yield* postMcp({
    handler: params.handler,
    body: {
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: "2025-11-25",
        capabilities: {},
        clientInfo: { name: "test-client", version: "1.0.0" },
      },
    },
    ...(params.origin === undefined ? {} : { origin: params.origin }),
  });
  const resultObj = Predicate.isObject(json.result)
    ? (json.result as { readonly instructions?: unknown; readonly serverInfo?: unknown })
    : undefined;
  const serverInfo = Predicate.isObject(resultObj?.serverInfo)
    ? (resultObj.serverInfo as { readonly name?: unknown })
    : undefined;
  return {
    response,
    sessionId: response.headers.get("mcp-session-id"),
    instructions: Predicate.isString(resultObj?.instructions) ? resultObj.instructions : "",
    serverName: Predicate.isString(serverInfo?.name) ? serverInfo.name : "",
  };
});

export const callTool = Effect.fn("McpTestClient.callTool")(function* (params: {
  readonly handler: WebHandler;
  readonly id: number;
  readonly name: string;
  readonly args: Record<string, unknown>;
  readonly sessionId: string | null;
}) {
  const { json } = yield* postMcp({
    handler: params.handler,
    body: {
      jsonrpc: "2.0",
      id: params.id,
      method: "tools/call",
      params: { name: params.name, arguments: params.args },
    },
    sessionId: params.sessionId,
  });
  return json.result as ToolCallResultPayload;
});

/** @stability unstable */
export const createPhase1Fixture = Effect.fn("McpTestClient.createPhase1Fixture")(function* () {
  const fs = yield* FileSystem.FileSystem;
  const pathService = yield* Path.Path;
  const base = yield* fs.makeTempDirectoryScoped({ prefix: "gwh-phase1-" });
  const workspaceDir = pathService.join(base, "workspace");
  const outsideDir = pathService.join(base, "outside");

  yield* fs.makeDirectory(pathService.join(workspaceDir, ".agents", "skills", "demo-skill"), {
    recursive: true,
  });
  yield* fs.makeDirectory(outsideDir, { recursive: true });
  yield* fs.writeFileString(
    pathService.join(workspaceDir, "AGENTS.md"),
    "Follow strict Effect patterns.\n",
  );
  yield* fs.writeFileString(
    pathService.join(workspaceDir, ".agents", "skills", "demo-skill", "SKILL.md"),
    "---\nname: demo-skill\ndescription: Demo skill description\n---\n# Demo\n",
  );

  const packageJson = yield* Schema.encodeEffect(UnknownFromJsonString)({
    name: "demo-workspace",
    packageManager: "pnpm@10.0.0",
    scripts: { lint: "node -e \"console.log('lint ok')\"", test: 'node -e "process.exit(1)"' },
  });
  yield* fs.writeFileString(pathService.join(workspaceDir, "package.json"), packageJson);
  yield* fs.writeFileString(pathService.join(workspaceDir, "a.txt"), "one\ntwo\nthree\n");
  yield* fs.writeFileString(pathService.join(workspaceDir, "b.txt"), "hello world\n");
  const pixelBytes = yield* Schema.decodeEffect(Schema.Uint8ArrayFromBase64)(ONE_PIXEL_PNG_BASE64);
  yield* fs.writeFile(pathService.join(workspaceDir, "pixel.png"), pixelBytes);
  yield* fs.writeFileString(pathService.join(outsideDir, "secret.txt"), "outside-secret\n");
  yield* fs.symlink(
    pathService.join(outsideDir, "secret.txt"),
    pathService.join(workspaceDir, "leak.txt"),
  );

  return { base, workspaceDir, outsideDir };
});
