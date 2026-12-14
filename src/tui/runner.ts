import { homedir } from "node:os";

import {
  Clock,
  Deferred,
  Duration,
  Effect,
  Exit,
  Layer,
  Option,
  Queue,
  Schedule,
  Scope,
  Stream,
  String as Str,
  SubscriptionRef,
} from "effect";

import { HarnessEventBus, type HarnessEventBusService, makeTuiLoggerLayer } from "../mcp/logging";
import { makeHttpServerLayer, type ServerConfig } from "../mcp/server";
import { WorkspaceGuard } from "../workspace/confinement";
import { type GitSummary, readGitSummary } from "../workspace/context";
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
import { getMaxScrollOffset, renderTuiFrame } from "./render";
import {
  applyHarnessEvent,
  clearActivity,
  closeInspect,
  copyableMcpUrl,
  makeInitialTuiState,
  scrollTui,
  stepSelection,
  toggleInspect,
  type TuiState,
} from "./state";
import { startTunnel, type TunnelProvider, type TunnelState } from "./tunnel";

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
  if (data === "\r" || data === "\n" || data === "i" || data === "I") {
    return SubscriptionRef.update(stateRef, toggleInspect);
  }
  if (data === "\u001B") {
    return SubscriptionRef.update(stateRef, closeInspect);
  }
  if (data === "\u001B[D" || data === "[") {
    return SubscriptionRef.update(stateRef, (state) => stepSelection({ state, delta: -1 }));
  }
  if (data === "\u001B[C" || data === "]") {
    return SubscriptionRef.update(stateRef, (state) => stepSelection({ state, delta: 1 }));
  }
  if (data === "c" || data === "C") {
    return copyUrlAction(stateRef);
  }
  if (data === "l" || data === "L") {
    return SubscriptionRef.update(stateRef, clearActivity);
  }
  if (data === "\u001B[A" || data === "k") {
    return SubscriptionRef.update(stateRef, (state) =>
      scrollTui({
        state,
        delta: state.inspecting ? -1 : -2,
        maxOffset: getMaxScrollOffset(state),
      }),
    );
  }
  if (data === "\u001B[B" || data === "j") {
    return SubscriptionRef.update(stateRef, (state) =>
      scrollTui({
        state,
        delta: state.inspecting ? 1 : 2,
        maxOffset: getMaxScrollOffset(state),
      }),
    );
  }
  if (data === "\u001B[5~") {
    return SubscriptionRef.update(stateRef, (state) =>
      scrollTui({ state, delta: -10, maxOffset: getMaxScrollOffset(state) }),
    );
  }
  if (data === "\u001B[6~") {
    return SubscriptionRef.update(stateRef, (state) =>
      scrollTui({ state, delta: 10, maxOffset: getMaxScrollOffset(state) }),
    );
  }
  if (data === "G") {
    return SubscriptionRef.update(stateRef, (s) =>
      s.inspecting ? { ...s, inspectorScrollOffset: 0 } : { ...s, scrollOffset: 0 },
    );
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

const resolveWorkspaceGuard = (cwd: string) =>
  Effect.gen(function* () {
    const guard = yield* WorkspaceGuard;
    return Option.some(guard);
  }).pipe(
    // @effect-diagnostics-next-line strictEffectProvide:off
    Effect.provide(WorkspaceGuard.layer(cwd)),
    Effect.orElseSucceed(() => Option.none<WorkspaceGuard["Service"]>()),
  );

const loadGitSummary = (guardOpt: Option.Option<WorkspaceGuard["Service"]>) =>
  Option.isSome(guardOpt)
    ? readGitSummary(guardOpt.value).pipe(Effect.orElseSucceed(() => Option.none<GitSummary>()))
    : Effect.succeed(Option.none<GitSummary>());

const refreshGitStatus = (
  guardOpt: Option.Option<WorkspaceGuard["Service"]>,
  stateRef: SubscriptionRef.SubscriptionRef<TuiState>,
) =>
  loadGitSummary(guardOpt).pipe(
    Effect.flatMap((git) =>
      SubscriptionRef.update(stateRef, (s) => ({
        ...s,
        gitBranch: Option.map(git, (g) => g.branch),
        gitDirtyFiles: Option.isSome(git) ? git.value.dirtyFiles : 0,
      })),
    ),
  );

const runScopedTuiSession = Effect.fn("TuiRunner.session")(function* (params: {
  readonly config: ServerConfig;
  readonly guardOpt: Option.Option<WorkspaceGuard["Service"]>;
  readonly eventBus: HarnessEventBusService;
  readonly localUrl: string;
  readonly tunnelProvider: TunnelProvider;
  readonly tunnelRef: SubscriptionRef.SubscriptionRef<TunnelState>;
  readonly stateRef: SubscriptionRef.SubscriptionRef<TuiState>;
  readonly quitSignal: Deferred.Deferred<void>;
}) {
  const { config, guardOpt, eventBus, localUrl, tunnelProvider, tunnelRef, stateRef, quitSignal } =
    params;
  const scope = yield* Scope.Scope;
  yield* acquireTerminalScreen;
  yield* attachTerminalListeners({ stateRef, quitSignal });
  const initial = yield* SubscriptionRef.get(stateRef);
  yield* writeFrame(initial);

  const gitRefreshQueue = yield* Queue.sliding<boolean>(1);
  yield* Stream.fromQueue(gitRefreshQueue).pipe(
    Stream.runForEach(() => refreshGitStatus(guardOpt, stateRef)),
    Effect.forkIn(scope),
  );

  yield* stateRef.pipe(
    SubscriptionRef.changes,
    Stream.runForEach(writeFrame),
    Effect.forkIn(scope),
  );
  yield* eventBus.events.pipe(
    Stream.runForEach((event) =>
      Effect.gen(function* () {
        yield* SubscriptionRef.update(stateRef, (state) => applyHarnessEvent({ state, event }));
        if (event.kind === "tool_end" && event.mutated) {
          yield* Queue.offer(gitRefreshQueue, true);
        }
      }),
    ),
    Effect.forkIn(scope),
  );
  yield* tunnelRef.pipe(
    SubscriptionRef.changes,
    Stream.runForEach((tunnel) => SubscriptionRef.update(stateRef, (s) => ({ ...s, tunnel }))),
    Effect.forkIn(scope),
  );
  yield* startSpinnerLoop(stateRef).pipe(Effect.forkIn(scope));

  if (tunnelProvider !== "none") {
    yield* startTunnel({
      provider: tunnelProvider,
      localUrl,
      mcpPath: config.path,
      stateRef: tunnelRef,
    });
  }
  yield* makeHttpServerLayer({ ...config, eventBus }).pipe(
    Layer.launch,
    Effect.raceFirst(Deferred.await(quitSignal)),
  );
});

/**
 * Runs the interactive read-only TUI alongside the MCP HTTP server
 * and optional automatic quick tunnel (`cloudflared` or `ngrok`).
 *
 * @stability unstable
 */
export const runTuiApp = Effect.fn("TuiRunner.run")(function* (params: {
  readonly config: ServerConfig;
  readonly tunnelProvider: TunnelProvider;
}) {
  const { config, tunnelProvider } = params;
  const eventBus = yield* HarnessEventBus.make;
  const localUrl = `http://${config.host}:${config.port}`;
  const guardOpt = yield* resolveWorkspaceGuard(config.cwd);
  const gitSummary = yield* loadGitSummary(guardOpt);
  const gitBranch = Option.map(gitSummary, (g) => g.branch);
  const gitDirtyFiles = Option.isSome(gitSummary) ? gitSummary.value.dirtyFiles : 0;
  const nowMs = yield* Clock.currentTimeMillis;
  const size = readTerminalSize();
  const initialTunnel: TunnelState =
    tunnelProvider === "none"
      ? { status: "disabled" }
      : { status: "starting", provider: tunnelProvider };

  const tunnelRef = yield* SubscriptionRef.make<TunnelState>(initialTunnel);
  const stateRef = yield* SubscriptionRef.make<TuiState>(
    makeInitialTuiState({
      cwd: config.cwd,
      displayCwd: shortenHomeDir(config.cwd),
      gitBranch,
      gitDirtyFiles,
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
      guardOpt,
      eventBus,
      localUrl,
      tunnelProvider,
      tunnelRef,
      stateRef,
      quitSignal,
    }),
  ).pipe(
    // @effect-diagnostics-next-line strictEffectProvide:off
    Effect.provide(makeTuiLoggerLayer(eventBus)),
  );
});
