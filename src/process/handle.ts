import {
  type Cause,
  Clock,
  Duration,
  Effect,
  Exit,
  Fiber,
  Option,
  Queue,
  Result,
  Scope,
  Stream,
  SubscriptionRef,
} from "effect";
import { ChildProcess, type ChildProcessSpawner } from "effect/process";

import { formatOutputEntries, ProcessOutputBuffer, type ReadBufferOptions } from "./buffer";
import { ProcessManagerError, type ProcessStatus, type StopSignal } from "./format";

const STREAM_FLUSH_WAIT_MS = 100;
const KILL_CONFIRM_WAIT_MS = 1_000;
const utf8Encoder = new TextEncoder();

export interface SpawnHandleInput {
  readonly id: string;
  readonly command: string;
  readonly cwd: string;
  readonly displayCwd: string;
  readonly env?: Readonly<Record<string, string>> | undefined;
}

export interface ProcessSnapshot {
  readonly status: ProcessStatus;
  readonly exitCode: number | null;
  readonly signal: string | null;
  readonly exitedAt: number | undefined;
  readonly stdinClosed: boolean;
  readonly nextCursor: number;
}

export interface ManagedProcessHandle {
  readonly id: string;
  readonly pid: number;
  readonly command: string;
  readonly cwd: string;
  readonly displayCwd: string;
  readonly startedAt: number;
  readonly buffer: ProcessOutputBuffer;
  readonly snapshot: Effect.Effect<ProcessSnapshot>;
  readonly readFormatted: (options?: ReadBufferOptions) => {
    readonly output: string;
    readonly nextCursor: number;
    readonly droppedEntries: number;
  };
  readonly waitUntil: (
    predicate: (snapshot: ProcessSnapshot) => boolean,
    timeoutMs: number,
  ) => Effect.Effect<boolean>;
  readonly writeStdin: (payload: string) => Effect.Effect<number, ProcessManagerError>;
  readonly stop: (signal: StopSignal, forceAfterMs: number) => Effect.Effect<boolean>;
}

type WaitUntilFn = (
  predicate: (snapshot: ProcessSnapshot) => boolean,
  timeoutMs: number,
) => Effect.Effect<boolean>;

interface HandleContext {
  readonly input: SpawnHandleInput;
  readonly startedAt: number;
  readonly processScope: Scope.Closeable;
  readonly child: ChildProcessSpawner.ChildProcessHandle;
  readonly stdinQueue: Queue.Queue<Uint8Array, Cause.Done>;
  readonly buffer: ProcessOutputBuffer;
  readonly stateRef: SubscriptionRef.SubscriptionRef<ProcessSnapshot>;
}

const INITIAL_SNAPSHOT: ProcessSnapshot = {
  status: "running",
  exitCode: null,
  signal: null,
  exitedAt: undefined,
  stdinClosed: false,
  nextCursor: 0,
};

const pumpStream = (
  ctx: HandleContext,
  streamName: "stdout" | "stderr",
  source: Stream.Stream<Uint8Array, unknown>,
) =>
  source.pipe(
    Stream.decodeText(),
    Stream.runForEach((chunk) =>
      Effect.sync(() => ctx.buffer.append(streamName, chunk)).pipe(
        Effect.flatMap((added) =>
          added > 0
            ? SubscriptionRef.update(ctx.stateRef, (s) => ({
                ...s,
                nextCursor: ctx.buffer.nextCursor,
              }))
            : Effect.void,
        ),
      ),
    ),
    Effect.ignore,
  );

const watchProcessExit = (
  ctx: HandleContext,
  stdoutFiber: Fiber.Fiber<void>,
  stderrFiber: Fiber.Fiber<void>,
) =>
  Effect.gen(function* () {
    const exitResult = yield* ctx.child.exitStatus.pipe(Effect.result);
    yield* Fiber.awaitAll([stdoutFiber, stderrFiber]).pipe(
      Effect.timeoutOption(Duration.millis(STREAM_FLUSH_WAIT_MS)),
    );
    const exitedAt = yield* Clock.currentTimeMillis;

    let exitCode: number | null = null;
    let signal: string | null = null;
    if (Result.isSuccess(exitResult)) {
      if ("code" in exitResult.success) {
        exitCode = Number(exitResult.success.code);
      } else {
        signal = exitResult.success.signal;
      }
    } else {
      ctx.buffer.append("stderr", `[spawn error] ${exitResult.failure.message}`);
    }

    yield* SubscriptionRef.update(ctx.stateRef, (s) => ({
      ...s,
      status: "exited" as const,
      exitCode,
      signal,
      exitedAt: s.exitedAt ?? exitedAt,
      stdinClosed: true,
      nextCursor: ctx.buffer.nextCursor,
    }));
    yield* Queue.end(ctx.stdinQueue).pipe(Effect.ignore);
  });

const makeWaitUntil =
  (stateRef: SubscriptionRef.SubscriptionRef<ProcessSnapshot>): WaitUntilFn =>
  (predicate, timeoutMs) => {
    if (timeoutMs <= 0) {
      return SubscriptionRef.get(stateRef).pipe(Effect.map(predicate));
    }
    return SubscriptionRef.changes(stateRef).pipe(
      Stream.filter(predicate),
      Stream.runHead,
      Effect.timeoutOption(Duration.millis(timeoutMs)),
      Effect.map((outcome) => Option.isSome(outcome) && Option.isSome(outcome.value)),
    );
  };

const makeWriteStdin = (ctx: HandleContext) =>
  Effect.fn("ManagedProcessHandle.writeStdin")(function* (
    payload: string,
  ): Effect.fn.Return<number, ProcessManagerError> {
    const current = yield* SubscriptionRef.get(ctx.stateRef);
    if (current.status !== "running" || current.stdinClosed) {
      return yield* ProcessManagerError.make({
        message: `Process '${ctx.input.id}' stdin is not writable`,
      });
    }
    const bytes = utf8Encoder.encode(payload);
    const offered = yield* Queue.offer(ctx.stdinQueue, bytes);
    if (!offered) {
      return yield* ProcessManagerError.make({
        message: `Process '${ctx.input.id}' stdin is not writable`,
      });
    }
    return bytes.byteLength;
  });

const makeStopHandle = (ctx: HandleContext, waitUntil: WaitUntilFn) =>
  Effect.fn("ManagedProcessHandle.stop")(function* (
    signal: StopSignal,
    forceAfterMs: number,
  ): Effect.fn.Return<boolean> {
    const current = yield* SubscriptionRef.get(ctx.stateRef);
    if (current.status === "exited") {
      yield* Scope.close(ctx.processScope, Exit.void);
      return true;
    }
    yield* SubscriptionRef.update(ctx.stateRef, (s) => ({ ...s, stdinClosed: true }));
    yield* Queue.end(ctx.stdinQueue).pipe(Effect.ignore);
    yield* ctx.child
      .kill({
        killSignal: signal,
        forceKillAfter: signal === "SIGKILL" ? undefined : Duration.millis(forceAfterMs),
      })
      .pipe(Effect.ignore);
    const exited = yield* waitUntil(
      (s) => s.status === "exited",
      signal === "SIGKILL" ? KILL_CONFIRM_WAIT_MS : forceAfterMs + KILL_CONFIRM_WAIT_MS,
    );
    if (!exited) {
      const exitedAt = yield* Clock.currentTimeMillis;
      yield* SubscriptionRef.update(ctx.stateRef, (s) => ({
        ...s,
        status: "exited" as const,
        signal: s.signal ?? signal,
        exitedAt: s.exitedAt ?? exitedAt,
      }));
    }
    yield* Scope.close(ctx.processScope, Exit.void);
    return false;
  });

const buildManagedHandle = (ctx: HandleContext): ManagedProcessHandle => {
  const waitUntil = makeWaitUntil(ctx.stateRef);
  return {
    id: ctx.input.id,
    pid: Number(ctx.child.pid),
    command: ctx.input.command,
    cwd: ctx.input.cwd,
    displayCwd: ctx.input.displayCwd,
    startedAt: ctx.startedAt,
    buffer: ctx.buffer,
    snapshot: SubscriptionRef.get(ctx.stateRef),
    readFormatted: (options?: ReadBufferOptions) => {
      const slice = ctx.buffer.read(options);
      return {
        output: formatOutputEntries(slice.entries),
        nextCursor: slice.nextCursor,
        droppedEntries: slice.droppedEntries,
      };
    },
    waitUntil,
    writeStdin: makeWriteStdin(ctx),
    stop: makeStopHandle(ctx, waitUntil),
  };
};

const attachProcessFibers = Effect.fnUntraced(function* (ctx: HandleContext) {
  const stdoutFiber = yield* Effect.forkIn(
    pumpStream(ctx, "stdout", ctx.child.stdout),
    ctx.processScope,
  );
  const stderrFiber = yield* Effect.forkIn(
    pumpStream(ctx, "stderr", ctx.child.stderr),
    ctx.processScope,
  );
  yield* Effect.forkIn(watchProcessExit(ctx, stdoutFiber, stderrFiber), ctx.processScope);
});

/** @stability unstable */
export const spawnManagedProcess = Effect.fn("ManagedProcessHandle.spawn")(function* (
  spawner: ChildProcessSpawner.ChildProcessSpawner["Service"],
  parentScope: Scope.Scope,
  input: SpawnHandleInput,
): Effect.fn.Return<ManagedProcessHandle, ProcessManagerError> {
  const processScope = yield* Scope.fork(parentScope);
  const stdinQueue = yield* Queue.unbounded<Uint8Array, Cause.Done>();
  const startedAt = yield* Clock.currentTimeMillis;

  const command = ChildProcess.make(input.command, {
    cwd: input.cwd,
    ...(input.env === undefined ? {} : { env: { ...input.env }, extendEnv: true }),
    shell: true,
    stdin: { stream: Stream.fromQueue(stdinQueue), endOnDone: true },
  });

  const child = yield* spawner.spawn(command).pipe(
    Scope.provide(processScope),
    Effect.tapError(() => Scope.close(processScope, Exit.void)),
    Effect.mapError((error) =>
      ProcessManagerError.make({
        message: `Failed to spawn process '${input.id}': ${error.message}`,
      }),
    ),
  );

  const stateRef = yield* SubscriptionRef.make<ProcessSnapshot>(INITIAL_SNAPSHOT);
  const ctx: HandleContext = {
    input,
    startedAt,
    processScope,
    child,
    stdinQueue,
    buffer: new ProcessOutputBuffer(),
    stateRef,
  };
  yield* attachProcessFibers(ctx);
  return buildManagedHandle(ctx);
});
