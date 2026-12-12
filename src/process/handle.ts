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

import { scrubbedHostEnv } from "../workspace/env-scrub";
import { formatOutputEntries, ProcessOutputBuffer, type ReadBufferOptions } from "./buffer";
import { ProcessManagerError, type ProcessStatus, type StopSignal } from "./format";

const STREAM_FLUSH_WAIT_MS = 100;
const KILL_CONFIRM_WAIT_MS = 1_000;
const DEFAULT_PROCESS_ENV = { PYTHONUNBUFFERED: "1", NO_COLOR: "1", FORCE_COLOR: "0" } as const;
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
  readonly revision: number;
}

export interface WriteStdinOptions {
  readonly closeStdin?: boolean | undefined;
}

type WaitUntilFn = (
  predicate: (snapshot: ProcessSnapshot) => boolean,
  timeoutMs: number,
) => Effect.Effect<boolean>;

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
  readonly waitUntil: WaitUntilFn;
  readonly writeStdin: (
    payload: string,
    options?: WriteStdinOptions,
  ) => Effect.Effect<number, ProcessManagerError>;
  readonly stop: (signal: StopSignal, forceAfterMs: number) => Effect.Effect<boolean>;
  readonly closeScope: Effect.Effect<void>;
}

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
  revision: 0,
};

const bumpSnapshot = (ctx: HandleContext) =>
  SubscriptionRef.update(ctx.stateRef, (s) => ({
    ...s,
    nextCursor: ctx.buffer.nextCursor,
    revision: s.revision + 1,
  }));

const endStdin = (ctx: HandleContext) =>
  SubscriptionRef.update(ctx.stateRef, (s) => ({ ...s, stdinClosed: true })).pipe(
    Effect.andThen(Queue.end(ctx.stdinQueue)),
    Effect.ignore,
  );

const pumpStream = (
  ctx: HandleContext,
  streamName: "stdout" | "stderr",
  source: Stream.Stream<Uint8Array, unknown>,
) =>
  source.pipe(
    Stream.decodeText(),
    Stream.runForEach((chunk) =>
      chunk.length === 0
        ? Effect.void
        : Effect.sync(() => ctx.buffer.append(streamName, chunk)).pipe(
            Effect.andThen(bumpSnapshot(ctx)),
          ),
    ),
    Effect.andThen(
      Effect.sync(() => ctx.buffer.flush(streamName)).pipe(
        Effect.flatMap((flushed) => (flushed > 0 ? bumpSnapshot(ctx) : Effect.void)),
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
      ctx.buffer.append("stderr", `[spawn error] ${exitResult.failure.message}\n`);
    }
    ctx.buffer.flush();

    yield* SubscriptionRef.update(ctx.stateRef, (s) => ({
      ...s,
      status: "exited" as const,
      exitCode,
      signal,
      exitedAt: s.exitedAt ?? exitedAt,
      stdinClosed: true,
      nextCursor: ctx.buffer.nextCursor,
      revision: s.revision + 1,
    }));
    yield* Queue.end(ctx.stdinQueue).pipe(Effect.ignore);
    yield* Scope.close(ctx.processScope, Exit.void);
  });

const makeWaitUntil =
  (stateRef: SubscriptionRef.SubscriptionRef<ProcessSnapshot>): WaitUntilFn =>
  (predicate, timeoutMs) =>
    timeoutMs <= 0
      ? SubscriptionRef.get(stateRef).pipe(Effect.map(predicate))
      : SubscriptionRef.changes(stateRef).pipe(
          Stream.filter(predicate),
          Stream.runHead,
          Effect.timeoutOption(Duration.millis(timeoutMs)),
          Effect.map((outcome) => Option.isSome(outcome) && Option.isSome(outcome.value)),
        );

const makeWriteStdin = (ctx: HandleContext) =>
  Effect.fn("ManagedProcessHandle.writeStdin")(function* (
    payload: string,
    options?: WriteStdinOptions,
  ): Effect.fn.Return<number, ProcessManagerError> {
    const current = yield* SubscriptionRef.get(ctx.stateRef);
    const notWritable = ProcessManagerError.make({
      message: `Process '${ctx.input.id}' stdin is not writable`,
    });
    if (current.status !== "running" || current.stdinClosed) {
      return yield* notWritable;
    }
    const bytes = utf8Encoder.encode(payload);
    if (bytes.byteLength > 0 && !(yield* Queue.offer(ctx.stdinQueue, bytes))) {
      return yield* notWritable;
    }
    if (options?.closeStdin === true) {
      yield* endStdin(ctx);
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
    yield* endStdin(ctx);
    yield* ctx.child
      .kill({
        killSignal: signal,
        forceKillAfter: signal === "SIGKILL" ? undefined : Duration.millis(forceAfterMs),
      })
      .pipe(Effect.ignore);
    const waitMs =
      signal === "SIGKILL" ? KILL_CONFIRM_WAIT_MS : forceAfterMs + KILL_CONFIRM_WAIT_MS;
    if (!(yield* waitUntil((s) => s.status === "exited", waitMs))) {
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
    closeScope: Scope.close(ctx.processScope, Exit.void),
  };
};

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
    env: { ...scrubbedHostEnv(), ...DEFAULT_PROCESS_ENV, ...input.env },
    extendEnv: false,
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
  const ctx: HandleContext = {
    input,
    startedAt,
    processScope,
    child,
    stdinQueue,
    buffer: new ProcessOutputBuffer(),
    stateRef: yield* SubscriptionRef.make<ProcessSnapshot>(INITIAL_SNAPSHOT),
  };
  const stdoutFiber = yield* Effect.forkIn(pumpStream(ctx, "stdout", child.stdout), processScope);
  const stderrFiber = yield* Effect.forkIn(pumpStream(ctx, "stderr", child.stderr), processScope);
  yield* Effect.forkIn(watchProcessExit(ctx, stdoutFiber, stderrFiber), parentScope);
  return buildManagedHandle(ctx);
});
