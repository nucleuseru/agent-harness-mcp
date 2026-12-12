// @effect-diagnostics-next-line nodeBuiltinImport:off
import { createServer } from "node:http";

import { NodeHttpServer, NodeServices } from "@effect/platform-node";
import { Effect, Layer, String as Str } from "effect";
import { McpProtocol, McpServer } from "effect/ai";
import { HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/http";

import { type ResolvedHarnessConfig, WorkspaceConfig } from "../workspace/config";
import { WorkspaceGuard } from "../workspace/confinement";
import { collectWorkspaceSnapshot, formatWorkspaceInstructions } from "../workspace/context";
import { httpLoggingMiddleware, makeOtlpLayer } from "./logging";
import { makeWorkspaceRegistrations } from "./registrations";

export interface ServerConfig {
  readonly cwd: string;
  readonly host: string;
  readonly port: number;
  readonly path: `/${string}`;
  readonly readOnly: boolean;
  readonly allowedOrigins: ReadonlyArray<string>;
  readonly requireOrigin?: boolean | undefined;
  readonly sandbox?: boolean | undefined;
  readonly allowExternalBrowser?: boolean | undefined;
}

const MCP_PROTOCOLS = [
  McpProtocol.v2025_11_25,
  McpProtocol.v2025_06_18,
  McpProtocol.v2025_03_26,
  McpProtocol.v2026_07_28,
] as const;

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

const buildConfiguredRoutesLayer = (params: {
  readonly config: ServerConfig;
  readonly workspaceConfig: ResolvedHarnessConfig;
}) => {
  const { config, workspaceConfig } = params;
  const configLayer = Layer.succeed(WorkspaceConfig, workspaceConfig);
  const workspaceLayer = WorkspaceGuard.layer(config.cwd, {
    extraProtectedPaths: workspaceConfig.protectedPaths,
  });
  const baseLayer = Layer.mergeAll(workspaceLayer, configLayer).pipe(
    Layer.provideMerge(NodeServices.layer),
  );

  return Layer.unwrap(
    Effect.gen(function* () {
      const guard = yield* WorkspaceGuard;
      const snapshot = yield* collectWorkspaceSnapshot(guard, workspaceConfig.contextExtraFiles);
      const mcpLayer = McpServer.layerHttp({
        name: "Web Agent Harness",
        version: "0.0.0",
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
        registrations: makeWorkspaceRegistrations({ readOnly: config.readOnly, baseLayer }),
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

/** @stability unstable */
export const makeMcpRoutesLayer = (config: ServerConfig) => {
  const loadedConfigLayer = WorkspaceConfig.layer(config.cwd, {
    sandboxEnabled: config.sandbox,
    allowExternalBrowser: config.allowExternalBrowser,
  }).pipe(Layer.provide(NodeServices.layer));

  return Layer.unwrap(
    Effect.gen(function* () {
      const workspaceConfig = yield* WorkspaceConfig;
      return buildConfiguredRoutesLayer({ config, workspaceConfig });
    }),
  ).pipe(Layer.provide(loadedConfigLayer));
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
    Layer.provide(makeOtlpLayer()),
  );
