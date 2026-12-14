// @effect-diagnostics-next-line nodeBuiltinImport:off
import { createServer } from "node:http";

import { NodeHttpServer, NodeServices } from "@effect/platform-node";
import { Effect, Layer, Path, String as Str } from "effect";
import { McpProtocol, McpServer } from "effect/ai";
import { HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/http";

import { APP_VERSION } from "../shared/version";
import { WorkspaceGuard } from "../workspace/confinement";
import { collectWorkspaceSnapshot, formatWorkspaceInstructions } from "../workspace/context";
import { CommandSandbox } from "../workspace/sandbox";
import { HarnessEventBus, type HarnessEventBusService, httpLoggingMiddleware } from "./logging";
import { ToolMiddleware } from "./middleware/tool-middleware";
import {
  CodingToolkit,
  CodingToolkitHandlersLayer,
  ReadOnlyToolkit,
  ReadOnlyToolkitHandlersLayer,
} from "./tools/index";
import { toMcpContentBlocks } from "./tools/shared";

export interface ServerConfig {
  readonly cwd: string;
  readonly host: string;
  readonly port: number;
  readonly path: `/${string}`;
  readonly readOnly: boolean;
  readonly allowedOrigins: ReadonlyArray<string>;
  readonly requireOrigin?: boolean | undefined;
  readonly sandbox?: boolean | undefined;
  readonly eventBus?: HarnessEventBusService | undefined;
}

const MCP_PROTOCOLS = [
  McpProtocol.v2025_11_25,
  McpProtocol.v2025_06_18,
  McpProtocol.v2025_03_26,
  McpProtocol.v2026_07_28,
] as const;

const CONTENT_MAPPERS = {
  read: toMcpContentBlocks,
  batch: toMcpContentBlocks,
} as const;

const isHealthPath = (url: string): boolean => url === "/health" || Str.startsWith("/health?")(url);

const requireOriginMiddleware = HttpRouter.use((router) =>
  router.addGlobalMiddleware((next) =>
    Effect.gen(function* () {
      const request = yield* HttpServerRequest.HttpServerRequest;
      if (request.method === "GET" && isHealthPath(request.url)) {
        return yield* next;
      }
      const origin = request.headers["origin"];
      if (origin === undefined || Str.trim(origin).length === 0) {
        return HttpServerResponse.text("Missing Origin header", { status: 403 });
      }
      return yield* next;
    }),
  ),
);

const resolveServerName = (pathService: Path.Path, rootRealPath: string): string => {
  const dirName = pathService.basename(rootRealPath);
  return dirName.length > 0 ? dirName : rootRealPath;
};

const makeHealthRouteLayer = (config: ServerConfig) =>
  HttpRouter.add(
    "GET",
    "/health",
    HttpServerResponse.json({
      status: "ok",
      mode: config.readOnly ? "read-only" : "read-write",
      cwd: config.cwd,
      mcpPath: config.path,
    }),
  );

/** @stability unstable */
export const makeMcpRoutesLayer = (config: ServerConfig) => {
  const eventBusLayer =
    config.eventBus === undefined ? Layer.empty : Layer.succeed(HarnessEventBus, config.eventBus);
  const baseLayer = Layer.mergeAll(WorkspaceGuard.layer(config.cwd), eventBusLayer).pipe(
    Layer.provideMerge(NodeServices.layer),
  );
  const registrations = config.readOnly
    ? McpServer.toolkit(ReadOnlyToolkit, { content: CONTENT_MAPPERS }).pipe(
        Layer.provide(ReadOnlyToolkitHandlersLayer),
        Layer.provide(ToolMiddleware.layer.pipe(Layer.provideMerge(baseLayer))),
      )
    : McpServer.toolkit(CodingToolkit, { content: CONTENT_MAPPERS }).pipe(
        Layer.provide(CodingToolkitHandlersLayer),
        Layer.provide(
          Layer.mergeAll(ToolMiddleware.layer, CommandSandbox.layer(config.sandbox === true)).pipe(
            Layer.provideMerge(baseLayer),
          ),
        ),
      );

  return Layer.unwrap(
    Effect.gen(function* () {
      const guard = yield* WorkspaceGuard;
      const pathService = yield* Path.Path;
      const snapshot = yield* collectWorkspaceSnapshot(guard);
      const mcpLayer = McpServer.layerHttp({
        name: resolveServerName(pathService, guard.rootRealPath),
        version: APP_VERSION,
        instructions: formatWorkspaceInstructions({
          cwd: config.cwd,
          readOnly: config.readOnly,
          snapshot,
        }),
        path: config.path,
        protocols: [...MCP_PROTOCOLS],
        allowedOrigins: config.allowedOrigins,
        allowSessionTermination: true,
        allowSubscriptions: false,
        registrations,
      });
      const routesLayer = Layer.mergeAll(
        mcpLayer,
        makeHealthRouteLayer(config),
        httpLoggingMiddleware,
      );
      return config.requireOrigin === true
        ? Layer.mergeAll(routesLayer, requireOriginMiddleware)
        : routesLayer;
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
