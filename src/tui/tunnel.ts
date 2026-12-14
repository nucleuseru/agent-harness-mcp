import {
  Duration,
  Effect,
  Option,
  Result,
  Scope,
  Stream,
  String as Str,
  SubscriptionRef,
} from "effect";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

export type TunnelState =
  | { readonly status: "disabled" }
  | { readonly status: "starting" }
  | { readonly status: "ready"; readonly baseUrl: string; readonly mcpUrl: string }
  | { readonly status: "error"; readonly message: string };

const TRY_CLOUDFLARE_PATTERN = /https:\/\/[a-z0-9-]+\.trycloudflare\.com/iu;
const KILL_FORCE_AFTER = Duration.seconds(2);

/** Extracts a `https://<id>.trycloudflare.com` quick-tunnel URL from a cloudflared log line. */
export const extractTryCloudflareUrl = (line: string): Option.Option<string> => {
  const match = TRY_CLOUDFLARE_PATTERN.exec(line);
  const url = match?.[0];
  return url === undefined ? Option.none() : Option.some(url);
};

export const buildTunnelMcpUrl = (params: {
  readonly baseUrl: string;
  readonly mcpPath: `/${string}`;
}): string => (params.mcpPath === "/" ? params.baseUrl : `${params.baseUrl}${params.mcpPath}`);

const watchTunnelOutput = (params: {
  readonly child: ChildProcessSpawner.ChildProcessHandle;
  readonly mcpPath: `/${string}`;
  readonly stateRef: SubscriptionRef.SubscriptionRef<TunnelState>;
}) =>
  Stream.merge(params.child.stdout, params.child.stderr).pipe(
    Stream.decodeText(),
    Stream.splitLines,
    Stream.runForEach((line) => {
      const maybeUrl = extractTryCloudflareUrl(line);
      if (Option.isNone(maybeUrl)) {
        return Effect.void;
      }
      const baseUrl = maybeUrl.value;
      const mcpUrl = buildTunnelMcpUrl({ baseUrl, mcpPath: params.mcpPath });
      return SubscriptionRef.set(params.stateRef, { status: "ready", baseUrl, mcpUrl });
    }),
    Effect.ignore,
  );

const watchTunnelExit = (params: {
  readonly child: ChildProcessSpawner.ChildProcessHandle;
  readonly stateRef: SubscriptionRef.SubscriptionRef<TunnelState>;
}) =>
  Effect.gen(function* () {
    const exitResult = yield* params.child.exitStatus.pipe(Effect.result);
    const current = yield* SubscriptionRef.get(params.stateRef);
    if (current.status === "error") {
      return;
    }
    const reason = Result.isSuccess(exitResult)
      ? "code" in exitResult.success
        ? `cloudflared exited with code ${exitResult.success.code}`
        : `cloudflared exited on signal ${exitResult.success.signal}`
      : `cloudflared failed: ${exitResult.failure.message}`;
    yield* SubscriptionRef.set(params.stateRef, { status: "error", message: reason });
  });

/**
 * Spawns `cloudflared tunnel --url <localUrl>` scoped to the current Effect scope so the
 * tunnel terminates automatically when the TUI exits.
 *
 * @stability unstable
 */
export const startCloudflaredTunnel = Effect.fn("TuiTunnel.start")(function* (params: {
  readonly localUrl: string;
  readonly mcpPath: `/${string}`;
  readonly stateRef: SubscriptionRef.SubscriptionRef<TunnelState>;
}) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const scope = yield* Scope.Scope;
  yield* SubscriptionRef.set(params.stateRef, { status: "starting" });

  const command = ChildProcess.make("cloudflared", [
    "tunnel",
    "--url",
    params.localUrl,
    "--no-autoupdate",
  ]);
  const spawned = yield* spawner.spawn(command).pipe(Effect.result);
  if (Result.isFailure(spawned)) {
    const msg = Str.includes("ENOENT")(spawned.failure.message)
      ? "cloudflared not found in PATH (install cloudflared or pass --no-tunnel)"
      : `Failed to start cloudflared: ${spawned.failure.message}`;
    yield* SubscriptionRef.set(params.stateRef, { status: "error", message: msg });
    return;
  }

  const child = spawned.success;
  yield* Effect.addFinalizer(() =>
    child.kill({ killSignal: "SIGTERM", forceKillAfter: KILL_FORCE_AFTER }).pipe(Effect.ignore),
  );
  yield* Effect.forkIn(
    watchTunnelOutput({ child, mcpPath: params.mcpPath, stateRef: params.stateRef }),
    scope,
  );
  yield* Effect.forkIn(watchTunnelExit({ child, stateRef: params.stateRef }), scope);
});
