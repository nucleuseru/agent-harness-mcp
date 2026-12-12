import { createServer } from "node:http";

import { NodeHttpServer, NodeServices } from "@effect/platform-node";
import { Effect, Layer } from "effect";
import { McpProtocol, McpServer } from "effect/ai";
import { HttpRouter, HttpServerResponse } from "effect/http";

import { WorkspaceGuard } from "../workspace/confinement";
import { collectWorkspaceSnapshot, formatWorkspaceInstructions } from "../workspace/context";
import {
  CodingToolkit,
  CodingToolkitLayer,
  ReadOnlyToolkit,
  ReadOnlyToolkitLayer,
  toMcpContentBlocks,
} from "./tools";

export interface ServerConfig {
  readonly cwd: string;
  readonly host: string;
  readonly port: number;
  readonly path: `/${string}`;
  readonly readOnly: boolean;
  readonly allowedOrigins: ReadonlyArray<string>;
}

const multimodalContentMappers = {
  read: toMcpContentBlocks,
  read_many: toMcpContentBlocks,
};

const makeToolkitRegistrations = (config: ServerConfig) => {
  const workspaceLayer = WorkspaceGuard.layer(config.cwd);
  return config.readOnly
    ? McpServer.toolkit(ReadOnlyToolkit, { content: multimodalContentMappers }).pipe(
        Layer.provide(ReadOnlyToolkitLayer),
        Layer.provide(workspaceLayer),
      )
    : McpServer.toolkit(CodingToolkit, { content: multimodalContentMappers }).pipe(
        Layer.provide(CodingToolkitLayer),
        Layer.provide(workspaceLayer),
        Layer.provide(NodeServices.layer),
      );
};

export const makeMcpRoutesLayer = (config: ServerConfig) =>
  Layer.unwrap(
    Effect.gen(function* () {
      const workspaceLayer = WorkspaceGuard.layer(config.cwd);
      const snapshot = yield* Effect.gen(function* () {
        const guard = yield* WorkspaceGuard;
        return yield* collectWorkspaceSnapshot(guard);
      }).pipe(Effect.provide(workspaceLayer), Effect.provide(NodeServices.layer));

      const mcpLayer = McpServer.layerHttp({
        name: "gemini-web-harness-mcp",
        version: "0.0.0",
        instructions: formatWorkspaceInstructions(config, snapshot),
        path: config.path,
        protocols: [
          McpProtocol.v2025_11_25,
          McpProtocol.v2025_06_18,
          McpProtocol.v2025_03_26,
          McpProtocol.v2026_07_28,
        ],
        allowedOrigins: config.allowedOrigins,
        allowSessionTermination: true,
        registrations: makeToolkitRegistrations(config),
      });

      const healthLayer = HttpRouter.add(
        "GET",
        "/health",
        HttpServerResponse.json({
          status: "ok",
          mode: config.readOnly ? "read-only" : "read-write",
          cwd: config.cwd,
          mcpPath: config.path,
        }),
      );

      return Layer.mergeAll(mcpLayer, healthLayer);
    }),
  );

const KEEP_ALIVE_TIMEOUT_MS = 65_000;
const HEADERS_TIMEOUT_MS = 70_000;

const createConfiguredServer = () => {
  const server = createServer();
  server.keepAliveTimeout = KEEP_ALIVE_TIMEOUT_MS;
  server.headersTimeout = HEADERS_TIMEOUT_MS;
  server.requestTimeout = 0;
  return server;
};

export const makeHttpServerLayer = (config: ServerConfig) =>
  HttpRouter.serve(makeMcpRoutesLayer(config)).pipe(
    Layer.provide(
      NodeHttpServer.layer(createConfiguredServer, {
        host: config.host,
        port: config.port,
      }),
    ),
  );
