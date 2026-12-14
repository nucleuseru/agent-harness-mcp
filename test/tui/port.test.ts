import { createServer, type Server } from "node:net";

import { expect, it } from "@effect/vitest";
import { Effect } from "effect";

import { resolveAvailablePort } from "../../src/tui/port";

const acquireOccupiedServer = (params: { readonly host: string; readonly port: number }) =>
  Effect.acquireRelease(
    Effect.callback<{ readonly server: Server; readonly port: number }, Error>((resume) => {
      const server = createServer();
      server.unref();
      server.once("error", (error) => {
        resume(Effect.fail(error));
      });
      server.once("listening", () => {
        const address = server.address();
        const boundPort =
          address !== null && typeof address === "object" ? address.port : params.port;
        resume(Effect.succeed({ server, port: boundPort }));
      });
      server.listen({ host: params.host, port: params.port, exclusive: true });
    }),
    ({ server }) =>
      Effect.callback<void>((resume) => {
        if (!server.listening) {
          resume(Effect.void);
          return;
        }
        server.close(() => {
          resume(Effect.void);
        });
      }),
  );

it.effect("assigns a random available port when preferredPort is omitted", () =>
  Effect.gen(function* () {
    const resolved = yield* resolveAvailablePort({ host: "127.0.0.1" });
    expect(resolved).toBeGreaterThan(0);
    expect(resolved).toBeLessThanOrEqual(65_535);
  }),
);

it.effect("returns the preferred port when it is available", () =>
  Effect.gen(function* () {
    const freePort = yield* resolveAvailablePort({ host: "127.0.0.1", preferredPort: 0 });
    const resolved = yield* resolveAvailablePort({ host: "127.0.0.1", preferredPort: freePort });
    expect(resolved).toBe(freePort);
  }),
);

it.effect("falls back to a subsequent port when the preferred port is occupied", () =>
  Effect.gen(function* () {
    const occupied = yield* acquireOccupiedServer({ host: "127.0.0.1", port: 0 });
    const resolved = yield* resolveAvailablePort({
      host: "127.0.0.1",
      preferredPort: occupied.port,
      maxSequentialProbes: 10,
    });
    expect(resolved).not.toBe(occupied.port);
    expect(resolved).toBeGreaterThan(0);
  }),
);

it.effect("falls back to an ephemeral port when sequential probes are exhausted", () =>
  Effect.gen(function* () {
    const occupied = yield* acquireOccupiedServer({ host: "127.0.0.1", port: 0 });
    const resolved = yield* resolveAvailablePort({
      host: "127.0.0.1",
      preferredPort: occupied.port,
      maxSequentialProbes: 0,
    });
    expect(resolved).not.toBe(occupied.port);
    expect(resolved).toBeGreaterThan(0);
  }),
);
