import { createServer } from "node:net";

import { Effect, Option, Schema } from "effect";

const MAX_PORT = 65_535;
const MAX_SEQUENTIAL_PROBES = 20;

class PortResolutionError extends Schema.TaggedError<PortResolutionError>()("PortResolutionError", {
  host: Schema.String,
  port: Schema.Number,
  message: Schema.String,
}) {}

const isAddrInUse = (error: NodeJS.ErrnoException): boolean => error.code === "EADDRINUSE";

const probePort = (params: {
  readonly host: string;
  readonly port: number;
}): Effect.Effect<Option.Option<number>, PortResolutionError> =>
  Effect.callback<Option.Option<number>, PortResolutionError>((resume) => {
    const server = createServer();
    server.unref();

    const onError = (error: NodeJS.ErrnoException) => {
      server.removeListener("listening", onListening);
      if (isAddrInUse(error)) {
        resume(Effect.succeedNone);
        return;
      }
      resume(
        Effect.fail(
          PortResolutionError.make({
            host: params.host,
            port: params.port,
            message: error.message,
          }),
        ),
      );
    };

    const onListening = () => {
      server.removeListener("error", onError);
      const address = server.address();
      const boundPort =
        address !== null && typeof address === "object" ? address.port : params.port;
      server.close(() => {
        resume(Effect.succeedSome(boundPort));
      });
    };

    server.once("error", onError);
    server.once("listening", onListening);
    server.listen({ host: params.host, port: params.port, exclusive: true });

    return Effect.sync(() => {
      server.removeListener("error", onError);
      server.removeListener("listening", onListening);
      if (server.listening) {
        server.close();
      }
    });
  });

/**
 * Resolves an available TCP port on `host`, starting from `preferredPort`.
 * When `preferredPort` is already in use (`EADDRINUSE`), probes consecutive ports
 * and falls back to an OS-assigned ephemeral port (`0`).
 */
export const resolveAvailablePort = Effect.fn("TuiPort.resolveAvailablePort")(function* (params: {
  readonly host: string;
  readonly preferredPort: number;
  readonly maxSequentialProbes?: number | undefined;
}) {
  const probes = params.maxSequentialProbes ?? MAX_SEQUENTIAL_PROBES;
  const maxCandidate = Math.min(MAX_PORT, params.preferredPort + probes);

  for (let candidate = params.preferredPort; candidate <= maxCandidate; candidate += 1) {
    const bound = yield* probePort({ host: params.host, port: candidate });
    if (Option.isSome(bound)) {
      return bound.value;
    }
    if (params.preferredPort === 0) {
      break;
    }
  }

  const ephemeral = yield* probePort({ host: params.host, port: 0 });
  if (Option.isSome(ephemeral)) {
    return ephemeral.value;
  }

  return yield* PortResolutionError.make({
    host: params.host,
    port: params.preferredPort,
    message: `Unable to find an available port on ${params.host}`,
  });
});
