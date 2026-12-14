import { homedir } from "node:os";

import {
  Clock,
  Deferred,
  Duration,
  Effect,
  Exit,
  Layer,
  Option,
  Schedule,
  Scope,
  Stream,
  String as Str,
  SubscriptionRef,
} from "effect";

import { HarnessEventBus, type HarnessEventBusService, makeTuiLoggerLayer } from "../mcp/logging";
import { makeHttpServerLayer, type ServerConfig } from "../mcp/server";
import { WorkspaceGuard } from "../workspace/confinement";
import { collectWorkspaceSnapshot } from "../workspace/context";
import {
  ALT_SCREEN_ENTER,
  ALT_SCREEN_EXIT,
  CLEAR_SCREEN,
  CURSOR_HIDE,
  CURSOR_HOME,
  CURSOR_SHOW,
  osc52Copy,
  SYNC_END,
  SYNC_START,
} from "./ansi";
import { renderTuiFrame } from "./render";
import { applyHarnessEvent, copyableMcpUrl, makeInitialTuiState, type TuiState } from "./state";
import { startCloudflaredTunnel, type TunnelState } from "./tunnel";

const SPINNER_TICK_MS = 100;
const TOAST_DURATION_MS = 2_500;
const DEFAULT_COLS = 100;
const DEFAULT_ROWS = 30;

const shortenHomeDir = (cwd: string): string => {
  const home = homedir();
  if (home.length === 0) {
    return cwd;
  }
  if (Str.startsWith(home)(cwd)) {
    return `~${Str.slice(home.length)(cwd)}`;
  }
  const varHome = `/var${home}`;
  if (Str.startsWith(varHome)(cwd)) {
    return `~${Str.slice(varHome.length)(cwd)}`;
  }
  return cwd;
};

const readTerminalSize = (): { readonly cols: number; readonly rows: number } => ({
  cols: process.stdout.columns ?? DEFAULT_COLS,
  rows: process.stdout.rows ?? DEFAULT_ROWS,
});

const writeStdout = (chunk: string): Effect.Effect<void> =>
  Effect.sync(() => {
    process.stdout.write(chunk);
  });

const writeFrame = (state: TuiState): Effect.Effect<void> =>
  writeStdout(`${SYNC_START}${CURSOR_HOME}${CLEAR_SCREEN}${renderTuiFrame(state)}${SYNC_END}`);

const acquireTerminalScreen = Effect.acquireRelease(
  Effect.sync(() => {
    process.stdout.write(`${ALT_SCREEN_ENTER}${CURSOR_HIDE}`);
    if (process.stdin.isTTY) {
      process.stdin.setRawMode(true);
      process.stdin.resume();
    }
  }),
  () =>
    Effect.sync(() => {
      if (process.stdin.isTTY) {
        process.stdin.setRawMode(false);
        process.stdin.pause();
      }
      process.stdout.write(`${CURSOR_SHOW}${ALT_SCREEN_EXIT}`);
    }),
);

const copyUrlAction = (stateRef: SubscriptionRef.SubscriptionRef<TuiState>) =>
  Effect.gen(function* () {
    const state = yield* SubscriptionRef.get(stateRef);
    const url = copyableMcpUrl(state);
    const nowMs = yield* Clock.currentTimeMillis;
    yield* writeStdout(osc52Copy(url));
    yield* SubscriptionRef.update(stateRef, (s) => ({
      ...s,
      nowMs,
      toast: Option.some({ text: `Copied ${url}`, expiresAtMs: nowMs + TOAST_DURATION_MS }),
    }));
  });

const handleKeyChunk = (params: {
  readonly data: string;
  readonly stateRef: SubscriptionRef.SubscriptionRef<TuiState>;
  readonly quitSignal: Deferred.Deferred<void>;
}): Effect.Effect<void> => {
  const { data, stateRef, quitSignal } = params;
  if (data === "\u0003" || data === "q" || data === "Q") {
    return Deferred.done(quitSignal, Exit.void).pipe(Effect.asVoid);
  }
  if (data === "c" || data === "C") {
    return copyUrlAction(stateRef);
  }
  if (data === "l" || data === "L") {
    return SubscriptionRef.update(stateRef, (s) => ({ ...s, items: [], scrollOffset: 0 }));
  }
  if (data === "\u001B[A" || data === "k") {
    return SubscriptionRef.update(stateRef, (s) => ({ ...s, scrollOffset: s.scrollOffset + 2 }));
  }
  if (data === "\u001B[B" || data === "j") {
    return SubscriptionRef.update(stateRef, (s) => ({
      ...s,
      scrollOffset: Math.max(0, s.scrollOffset - 2),
    }));
  }
  if (data === "\u001B[5~") {
    return SubscriptionRef.update(stateRef, (s) => ({ ...s, scrollOffset: s.scrollOffset + 10 }));
  }
  if (data === "\u001B[6~") {
    return SubscriptionRef.update(stateRef, (s) => ({
      ...s,
      scrollOffset: Math.max(0, s.scrollOffset - 10),
    }));
  }
  if (data === "G") {
    return SubscriptionRef.update(stateRef, (s) => ({ ...s, scrollOffset: 0 }));
  }
  return Effect.void;
};

const attachTerminalListeners = (params: {
  readonly stateRef: SubscriptionRef.SubscriptionRef<TuiState>;
  readonly quitSignal: Deferred.Deferred<void>;
}) => {
  const onData = (chunk: Buffer | string) => {
    const text = typeof chunk === "string" ? chunk : chunk.toString("utf8");
    Effect.runFork(handleKeyChunk({ data: text, ...params }));
  };
  const onResize = () => {
    const size = readTerminalSize();
    params.stateRef.pipe(
      SubscriptionRef.update((s) => ({ ...s, ...size })),
      Effect.runFork,
    );
  };
  return Effect.acquireRelease(
    Effect.sync(() => {
      process.stdin.on("data", onData);
      process.stdout.on("resize", onResize);
    }),
    () =>
      Effect.sync(() => {
        process.stdin.off("data", onData);
        process.stdout.off("resize", onResize);
      }),
  );
};

const startSpinnerLoop = (stateRef: SubscriptionRef.SubscriptionRef<TuiState>) =>
  Effect.gen(function* () {
    const state = yield* SubscriptionRef.get(stateRef);
    const hasActiveToast =
      Option.isSome(state.toast) && state.nowMs < state.toast.value.expiresAtMs;
    const needsTick =
      state.tunnel.status === "starting" || state.activeTools.length > 0 || hasActiveToast;
    if (!needsTick) {
      return;
    }
    const nowMs = yield* Clock.currentTimeMillis;
    yield* SubscriptionRef.update(stateRef, (s) => ({
      ...s,
      nowMs,
      spinnerIndex: (s.spinnerIndex + 1) % 10,
      toast: Option.isSome(s.toast) && nowMs >= s.toast.value.expiresAtMs ? Option.none() : s.toast,
    }));
  }).pipe(Effect.repeat(Schedule.spaced(Duration.millis(SPINNER_TICK_MS))), Effect.asVoid);

const loadGitBranch = (cwd: string) =>
  Effect.gen(function* () {
    const guard = yield* WorkspaceGuard;
    const snapshot = yield* collectWorkspaceSnapshot(guard);
    return Option.map(snapshot.git, (g) => g.branch);
  }).pipe(
    // @effect-diagnostics-next-line strictEffectProvide:off
    Effect.provide(WorkspaceGuard.layer(cwd)),
    Effect.orElseSucceed(() => Option.none<string>()),
  );

const runScopedTuiSession = Effect.fn("TuiRunner.session")(function* (params: {
  readonly config: ServerConfig;
  readonly eventBus: HarnessEventBusService;
  readonly localUrl: string;
  readonly enableTunnel: boolean;
  readonly tunnelRef: SubscriptionRef.SubscriptionRef<TunnelState>;
  readonly stateRef: SubscriptionRef.SubscriptionRef<TuiState>;
  readonly quitSignal: Deferred.Deferred<void>;
}) {
  const { config, eventBus, localUrl, enableTunnel, tunnelRef, stateRef, quitSignal } = params;
  const scope = yield* Scope.Scope;
  yield* acquireTerminalScreen;
  yield* attachTerminalListeners({ stateRef, quitSignal });
  const initial = yield* SubscriptionRef.get(stateRef);
  yield* writeFrame(initial);

  yield* stateRef.pipe(
    SubscriptionRef.changes,
    Stream.runForEach(writeFrame),
    Effect.forkIn(scope),
  );
  yield* eventBus.events.pipe(
    Stream.runForEach((event) =>
      SubscriptionRef.update(stateRef, (state) => applyHarnessEvent({ state, event })),
    ),
    Effect.forkIn(scope),
  );
  yield* tunnelRef.pipe(
    SubscriptionRef.changes,
    Stream.runForEach((tunnel) => SubscriptionRef.update(stateRef, (s) => ({ ...s, tunnel }))),
    Effect.forkIn(scope),
  );
  yield* startSpinnerLoop(stateRef).pipe(Effect.forkIn(scope));

  if (enableTunnel) {
    yield* startCloudflaredTunnel({ localUrl, mcpPath: config.path, stateRef: tunnelRef });
  }
  yield* makeHttpServerLayer({ ...config, eventBus }).pipe(
    Layer.launch,
    Effect.raceFirst(Deferred.await(quitSignal)),
  );
});

/**
 * Runs the interactive read-only TUI alongside the MCP HTTP server
 * and optional automatic `cloudflared` quick tunnel.
 *
 * @stability unstable
 */
export const runTuiApp = Effect.fn("TuiRunner.run")(function* (params: {
  readonly config: ServerConfig;
  readonly enableTunnel: boolean;
}) {
  const { config, enableTunnel } = params;
  const eventBus = yield* HarnessEventBus.make;
  const localUrl = `http://${config.host}:${config.port}`;
  const gitBranch = yield* loadGitBranch(config.cwd);
  const nowMs = yield* Clock.currentTimeMillis;
  const size = readTerminalSize();
  const initialTunnel: TunnelState = enableTunnel ? { status: "starting" } : { status: "disabled" };

  const tunnelRef = yield* SubscriptionRef.make<TunnelState>(initialTunnel);
  const stateRef = yield* SubscriptionRef.make<TuiState>(
    makeInitialTuiState({
      cwd: config.cwd,
      displayCwd: shortenHomeDir(config.cwd),
      gitBranch,
      readOnly: config.readOnly,
      sandbox: config.sandbox === true,
      localUrl,
      mcpPath: config.path,
      tunnel: initialTunnel,
      nowMs,
      cols: size.cols,
      rows: size.rows,
    }),
  );
  const quitSignal = yield* Deferred.make<void>();

  return yield* Effect.scoped(
    runScopedTuiSession({
      config,
      eventBus,
      localUrl,
      enableTunnel,
      tunnelRef,
      stateRef,
      quitSignal,
    }),
  ).pipe(
    // @effect-diagnostics-next-line strictEffectProvide:off
    Effect.provide(makeTuiLoggerLayer(eventBus)),
  );
});
