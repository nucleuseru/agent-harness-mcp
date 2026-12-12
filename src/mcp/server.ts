// @effect-diagnostics-next-line nodeBuiltinImport:off
import { createServer } from "node:http";

import { NodeHttpServer, NodeServices } from "@effect/platform-node";
import { Effect, Layer } from "effect";
import { McpProtocol, McpServer } from "effect/ai";
import { HttpRouter, HttpServerResponse } from "effect/http";

import { ProcessManager } from "../process/manager";
import { WorkspaceGuard } from "../workspace/confinement";
import { collectWorkspaceSnapshot, formatWorkspaceInstructions } from "../workspace/context";
import {
  CodingToolkit,
  CodingToolkitLayer,
  ReadOnlyToolkit,
  ReadOnlyToolkitLayer,
  toMcpContentBlocks,
} from "./tools/toolkits";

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

const makeToolkitRegistrations = (
  config: ServerConfig,
  workspaceLayer: ReturnType<typeof WorkspaceGuard.layer>,
) =>
  config.readOnly
    ? McpServer.toolkit(ReadOnlyToolkit, { content: multimodalContentMappers }).pipe(
        Layer.provide(ReadOnlyToolkitLayer),
        Layer.provide(workspaceLayer),
        Layer.provide(NodeServices.layer),
      )
    : McpServer.toolkit(CodingToolkit, { content: multimodalContentMappers }).pipe(
        Layer.provide(CodingToolkitLayer),
        Layer.provide(ProcessManager.layer),
        Layer.provide(workspaceLayer),
        Layer.provide(NodeServices.layer),
      );

/** @stability unstable */
export const makeMcpRoutesLayer = (config: ServerConfig) => {
  const workspaceLayer = WorkspaceGuard.layer(config.cwd);
  const baseLayer = Layer.provideMerge(workspaceLayer, NodeServices.layer);

  return Layer.unwrap(
    Effect.gen(function* () {
      const guard = yield* WorkspaceGuard;
      const snapshot = yield* collectWorkspaceSnapshot(guard);

      const mcpLayer = McpServer.layerHttp({
        name: "Web Agent Harness",
        version: "0.0.0",
        instructions: formatWorkspaceInstructions({
          cwd: config.cwd,
          readOnly: config.readOnly,
          snapshot,
        }),
        path: config.path,
        protocols: [
          McpProtocol.v2025_11_25,
          McpProtocol.v2025_06_18,
          McpProtocol.v2025_03_26,
          McpProtocol.v2026_07_28,
        ],
        allowedOrigins: config.allowedOrigins,
        allowSessionTermination: true,
        registrations: makeToolkitRegistrations(config, workspaceLayer),
      }).pipe(Layer.provide(baseLayer));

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
  ).pipe(Layer.provide(baseLayer));
};

const KEEP_ALIVE_TIMEOUT_MS = 65_000;
const HEADERS_TIMEOUT_MS = 70_000;

const createConfiguredServer = () => {
  const server = createServer();
  server.keepAliveTimeout = KEEP_ALIVE_TIMEOUT_MS;
  server.headersTimeout = HEADERS_TIMEOUT_MS;
  server.requestTimeout = 0;
  return server;
};

/** @stability unstable */
export const makeHttpServerLayer = (config: ServerConfig) =>
  HttpRouter.serve(makeMcpRoutesLayer(config)).pipe(
    Layer.provide(
      NodeHttpServer.layer(createConfiguredServer, {
        host: config.host,
        port: config.port,
      }),
    ),
  );
