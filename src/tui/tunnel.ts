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

export type ActiveTunnelProvider = "cloudflared" | "ngrok";
export type TunnelProvider = ActiveTunnelProvider | "none";

export type TunnelState =
  | { readonly status: "disabled" }
  | { readonly status: "starting"; readonly provider?: ActiveTunnelProvider | undefined }
  | {
      readonly status: "ready";
      readonly provider?: ActiveTunnelProvider | undefined;
      readonly baseUrl: string;
      readonly mcpUrl: string;
    }
  | {
      readonly status: "error";
      readonly provider?: ActiveTunnelProvider | undefined;
      readonly message: string;
    };

const TRY_CLOUDFLARE_PATTERN = /https:\/\/[a-z0-9-]+\.trycloudflare\.com/iu;
const NGROK_LOGFMT_URL_PATTERN = /\burl=(https:\/\/[^\s"]+)/iu;
const NGROK_HOST_PATTERN = /https:\/\/[a-z0-9.-]+\.ngrok(?:-free)?\.(?:app|dev|io)/iu;
const KILL_FORCE_AFTER = Duration.seconds(2);

/** Extracts a `https://<id>.trycloudflare.com` quick-tunnel URL from a cloudflared log line. */
export const extractTryCloudflareUrl = (line: string): Option.Option<string> => {
  const match = TRY_CLOUDFLARE_PATTERN.exec(line);
  const url = match?.[0];
  return url === undefined ? Option.none() : Option.some(url);
};

/** Extracts the public `https://` tunnel URL from an `ngrok --log=stdout --log-format=logfmt` line. */
export const extractNgrokUrl = (line: string): Option.Option<string> => {
  if (Str.includes("started tunnel")(line)) {
    const logfmtMatch = NGROK_LOGFMT_URL_PATTERN.exec(line);
    if (logfmtMatch?.[1] !== undefined) {
      return Option.some(logfmtMatch[1]);
    }
  }
  const hostMatch = NGROK_HOST_PATTERN.exec(line);
  return hostMatch?.[0] === undefined ? Option.none() : Option.some(hostMatch[0]);
};

const extractTunnelUrl = (params: {
  readonly provider: ActiveTunnelProvider;
  readonly line: string;
}): Option.Option<string> =>
  params.provider === "ngrok" ? extractNgrokUrl(params.line) : extractTryCloudflareUrl(params.line);

export const buildTunnelMcpUrl = (params: {
  readonly baseUrl: string;
  readonly mcpPath: `/${string}`;
}): string => (params.mcpPath === "/" ? params.baseUrl : `${params.baseUrl}${params.mcpPath}`);

const watchTunnelOutput = (params: {
  readonly provider: ActiveTunnelProvider;
  readonly child: ChildProcessSpawner.ChildProcessHandle;
  readonly mcpPath: `/${string}`;
  readonly stateRef: SubscriptionRef.SubscriptionRef<TunnelState>;
}) =>
  Stream.merge(params.child.stdout, params.child.stderr).pipe(
    Stream.decodeText(),
    Stream.splitLines,
    Stream.runForEach((line) => {
      const maybeUrl = extractTunnelUrl({ provider: params.provider, line });
      if (Option.isNone(maybeUrl)) {
        return Effect.void;
      }
      const baseUrl = maybeUrl.value;
      const mcpUrl = buildTunnelMcpUrl({ baseUrl, mcpPath: params.mcpPath });
      return SubscriptionRef.set(params.stateRef, {
        status: "ready",
        provider: params.provider,
        baseUrl,
        mcpUrl,
      });
    }),
    Effect.ignore,
  );

const watchTunnelExit = (params: {
  readonly provider: ActiveTunnelProvider;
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
        ? `${params.provider} exited with code ${exitResult.success.code}`
        : `${params.provider} exited on signal ${exitResult.success.signal}`
      : `${params.provider} failed: ${exitResult.failure.message}`;
    yield* SubscriptionRef.set(params.stateRef, {
      status: "error",
      provider: params.provider,
      message: reason,
    });
  });

const makeTunnelCommand = (provider: ActiveTunnelProvider, localUrl: string) =>
  provider === "ngrok"
    ? ChildProcess.make("ngrok", ["http", localUrl, "--log=stdout", "--log-format=logfmt"])
    : ChildProcess.make("cloudflared", ["tunnel", "--url", localUrl, "--no-autoupdate"]);

/**
 * Spawns a quick tunnel (`cloudflared` or `ngrok`) scoped to the current Effect scope so the
 * tunnel terminates automatically when the TUI exits.
 *
 * @stability unstable
 */
export const startTunnel = Effect.fn("TuiTunnel.start")(function* (params: {
  readonly provider: ActiveTunnelProvider;
  readonly localUrl: string;
  readonly mcpPath: `/${string}`;
  readonly stateRef: SubscriptionRef.SubscriptionRef<TunnelState>;
}) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const scope = yield* Scope.Scope;
  yield* SubscriptionRef.set(params.stateRef, { status: "starting", provider: params.provider });

  const command = makeTunnelCommand(params.provider, params.localUrl);
  const spawned = yield* spawner.spawn(command).pipe(Effect.result);
  if (Result.isFailure(spawned)) {
    const msg = Str.includes("ENOENT")(spawned.failure.message)
      ? `${params.provider} not found in PATH (install ${params.provider} or pass --no-tunnel)`
      : `Failed to start ${params.provider}: ${spawned.failure.message}`;
    yield* SubscriptionRef.set(params.stateRef, {
      status: "error",
      provider: params.provider,
      message: msg,
    });
    return;
  }

  const child = spawned.success;
  yield* Effect.addFinalizer(() =>
    child.kill({ killSignal: "SIGTERM", forceKillAfter: KILL_FORCE_AFTER }).pipe(Effect.ignore),
  );
  yield* Effect.forkIn(
    watchTunnelOutput({
      provider: params.provider,
      child,
      mcpPath: params.mcpPath,
      stateRef: params.stateRef,
    }),
    scope,
  );
  yield* Effect.forkIn(
    watchTunnelExit({ provider: params.provider, child, stateRef: params.stateRef }),
    scope,
  );
});
