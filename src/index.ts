#!/usr/bin/env node
import { NodeRuntime, NodeServices } from "@effect/platform-node";
import { Effect, Layer, Option, Path, Schema, String as Str } from "effect";
import { Command, Flag } from "effect/cli";

import { makeCliLoggerLayer } from "./mcp/logging";
import { makeHttpServerLayer, type ServerConfig } from "./mcp/server";
import { APP_VERSION } from "./shared/version";
import { resolveAvailablePort } from "./tui/port";
import { runTuiApp } from "./tui/runner";
import type { TunnelProvider } from "./tui/tunnel";

const DEFAULT_ALLOWED_ORIGINS = ["https://gemini.google.com"] as const;

const PortSchema = Schema.FiniteFromString.pipe(
  Schema.check(Schema.isInt()),
  Schema.check(Schema.isBetween({ minimum: 1, maximum: 65535 })),
);

const McpPathSchema = Schema.String.pipe(Schema.check(Schema.isStartingWith("/")));

const normalizePath = (value: string): `/${string}` =>
  Str.startsWith("/")(value) ? (value as `/${string}`) : `/${value}`;

const cli = Command.make(
  "agent-harness-mcp",
  {
    cwd: Flag.String("cwd").pipe(
      Flag.withAlias("C"),
      Flag.withDescription("Workspace root directory to confine tools to"),
      Flag.withDefault("."),
    ),
    port: Flag.String("port").pipe(
      Flag.withAlias("p"),
      Flag.withDescription("HTTP port to listen on (defaults to a random available port)"),
      Flag.withSchema(PortSchema),
      Flag.optional,
    ),
    host: Flag.String("host").pipe(
      Flag.withAlias("H"),
      Flag.withDescription("Host interface to bind to"),
      Flag.withDefault("127.0.0.1"),
    ),
    path: Flag.String("path").pipe(
      Flag.withDescription(
        "Streamable HTTP MCP endpoint path (defaults to /; use a high-entropy path like /mcp-<32-hex> for tunnels)",
      ),
      Flag.withSchema(McpPathSchema),
      Flag.withDefault("/"),
    ),
    readOnly: Flag.Boolean("read-only").pipe(
      Flag.withAlias("r"),
      Flag.withDescription("Expose only read-only tools (batch, read)"),
      Flag.withDefault(false),
    ),
    allowedOrigins: Flag.String("allowed-origin").pipe(
      Flag.withDescription(
        "Allowed browser Origin header (repeatable; defaults to https://gemini.google.com)",
      ),
      Flag.atLeast(0),
    ),
    requireOrigin: Flag.Boolean("require-origin").pipe(
      Flag.withDescription(
        "Reject HTTP requests without an Origin header (recommended for tunnels)",
      ),
      Flag.withDefault(false),
    ),
    sandbox: Flag.Boolean("sandbox").pipe(
      Flag.withDescription(
        "Enable fail-closed OS command sandboxing via @anthropic-ai/sandbox-runtime",
      ),
      Flag.withDefault(false),
    ),
    quiet: Flag.Boolean("quiet").pipe(
      Flag.withAlias("q"),
      Flag.withDescription("Suppress info/debug logs (errors only to stderr)"),
      Flag.withDefault(false),
    ),
    logLevel: Flag.String("log-level").pipe(
      Flag.withDescription(
        "Minimum stderr log level (all, trace, debug, info, warn, error, fatal, none)",
      ),
      Flag.withDefault("info"),
    ),
    noTui: Flag.Boolean("no-tui").pipe(
      Flag.withDescription("Disable the interactive TUI and emit structured logs to stderr"),
      Flag.withDefault(false),
    ),
    tunnel: Flag.Literals("tunnel", ["cloudflared", "ngrok", "none"]).pipe(
      Flag.withDescription("Quick tunnel provider in TUI mode"),
      Flag.withDefault("cloudflared"),
    ),
    noTunnel: Flag.Boolean("no-tunnel").pipe(
      Flag.withDescription(
        "Disable automatic quick tunneling in TUI mode (alias for --tunnel none)",
      ),
      Flag.withDefault(false),
    ),
  },
  Effect.fn("cli.run")(function* (args) {
    const pathService = yield* Path.Path;
    const requestedPort = Option.getOrUndefined(args.port);
    const resolvedPort = yield* resolveAvailablePort({
      host: args.host,
      preferredPort: requestedPort,
    });
    const config: ServerConfig = {
      cwd: pathService.resolve(args.cwd),
      host: args.host,
      port: resolvedPort,
      path: normalizePath(args.path),
      readOnly: args.readOnly,
      allowedOrigins:
        args.allowedOrigins.length > 0 ? args.allowedOrigins : DEFAULT_ALLOWED_ORIGINS,
      requireOrigin: args.requireOrigin,
      sandbox: args.sandbox,
    };

    const useTui = !args.noTui && process.stdout.isTTY;
    if (useTui) {
      const tunnelProvider: TunnelProvider = args.noTunnel ? "none" : args.tunnel;
      return yield* runTuiApp({
        config,
        tunnelProvider,
      });
    }

    const runServer = Effect.gen(function* () {
      if (requestedPort !== undefined && resolvedPort !== requestedPort) {
        yield* Effect.logWarning(
          `Port ${requestedPort} is already in use on ${config.host}; using port ${resolvedPort} instead`,
        );
      }
      yield* Effect.logInfo(
        `Starting Agent Harness MCP in ${config.readOnly ? "read-only" : "read-write"} mode`,
      );
      yield* Effect.logInfo(`Workspace root: ${config.cwd}`);
      yield* Effect.logInfo(`MCP endpoint: http://${config.host}:${config.port}${config.path}`);
      return yield* Layer.launch(makeHttpServerLayer(config));
    });

    return yield* runServer.pipe(
      // @effect-diagnostics-next-line strictEffectProvide:off
      Effect.provide(makeCliLoggerLayer({ quiet: args.quiet, logLevel: args.logLevel })),
    );
  }),
).pipe(
  Command.withDescription(
    "Streamable HTTP MCP server providing Agent Harness MCP coding workflows",
  ),
);

cli.pipe(
  Command.run({
    version: APP_VERSION,
  }),
  Effect.provide(NodeServices.layer),
  NodeRuntime.runMain,
);
