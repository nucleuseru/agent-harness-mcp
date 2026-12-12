import { NodeRuntime, NodeServices } from "@effect/platform-node";
import { Effect, Layer, Path, Schema, String as Str } from "effect";
import { Command, Flag } from "effect/cli";

import { makeHttpServerLayer, type ServerConfig } from "./mcp/server";

const DEFAULT_ALLOWED_ORIGINS = ["https://gemini.google.com"] as const;

const PortSchema = Schema.FiniteFromString.pipe(
  Schema.check(Schema.isInt()),
  Schema.check(Schema.isBetween({ minimum: 1, maximum: 65535 })),
);

const McpPathSchema = Schema.String.pipe(Schema.check(Schema.isStartingWith("/")));

const normalizePath = (value: string): `/${string}` =>
  Str.startsWith("/")(value) ? (value as `/${string}`) : `/${value}`;

const cli = Command.make(
  "web-agent-harness",
  {
    cwd: Flag.String("cwd").pipe(
      Flag.withAlias("C"),
      Flag.withDescription("Workspace root directory to confine tools to"),
      Flag.withDefault("."),
    ),
    port: Flag.String("port").pipe(
      Flag.withAlias("p"),
      Flag.withDescription("HTTP port to listen on"),
      Flag.withSchema(PortSchema),
      Flag.withDefault(3000),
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
      Flag.withDescription("Expose only read-only tools (read, read_many, grep, find, ls)"),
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
  },
  Effect.fn("cli.run")(function* (args) {
    const pathService = yield* Path.Path;
    const config: ServerConfig = {
      cwd: pathService.resolve(args.cwd),
      host: args.host,
      port: args.port,
      path: normalizePath(args.path),
      readOnly: args.readOnly,
      allowedOrigins:
        args.allowedOrigins.length > 0 ? args.allowedOrigins : DEFAULT_ALLOWED_ORIGINS,
      requireOrigin: args.requireOrigin,
    };

    yield* Effect.logInfo(
      `Starting Web Agent Harness in ${config.readOnly ? "read-only" : "read-write"} mode`,
    );
    yield* Effect.logInfo(`Workspace root: ${config.cwd}`);
    yield* Effect.logInfo(`MCP endpoint: http://${config.host}:${config.port}${config.path}`);

    return yield* Layer.launch(makeHttpServerLayer(config));
  }),
).pipe(
  Command.withDescription(
    "Streamable HTTP MCP server providing Web Agent Harness coding workflows",
  ),
);

cli.pipe(
  Command.run({
    version: "0.0.0",
  }),
  Effect.provide(NodeServices.layer),
  NodeRuntime.runMain,
);
