import {
  Array as Arr,
  Clock,
  Context,
  Duration,
  Effect,
  FileSystem,
  Layer,
  Option,
  Path,
  type Scope,
  Semaphore,
  String as Str,
} from "effect";
import { ChildProcessSpawner } from "effect/process";

import { WorkspaceGuard } from "../workspace/confinement";
import {
  clampMs,
  compileReadyRegex,
  type ListProcessesOptions,
  ProcessManagerError,
  type ProcessSummary,
  type ReadProcessOptions,
  type ReadProcessResult,
  type StartProcessOptions,
  type StartProcessResult,
  type StopProcessOptions,
  type StopProcessResult,
  type WriteProcessOptions,
  type WriteProcessResult,
} from "./format";
import { type ManagedProcessHandle, spawnManagedProcess } from "./handle";
import {
  baseStatusFields,
  getRequiredProcess,
  type ProcessRegistry,
  pruneExitedProcesses,
  resolveProcessCwd,
  snapshotAllProcesses,
  stopAllManagedProcesses,
  waitAfterStart,
} from "./registry";

export { ProcessManagerError };

const MAX_CONCURRENT_RUNNING = 10;
const DEFAULT_WRITE_WAIT_MS = 500;
const DEFAULT_STOP_FORCE_MS = 3_000;
const WRITE_SETTLE_MS = 50;

interface StartProcessParams {
  readonly fs: FileSystem.FileSystem;
  readonly pathService: Path.Path;
  readonly spawner: ChildProcessSpawner.ChildProcessSpawner["Service"];
  readonly managerScope: Scope.Scope;
  readonly guard: WorkspaceGuard["Service"];
  readonly registry: ProcessRegistry;
  readonly options: StartProcessOptions;
}

const assertStartCapacity = Effect.fnUntraced(function* (registry: ProcessRegistry) {
  const existing = yield* snapshotAllProcesses(registry.map);
  const runningCount = Arr.filter(existing, (entry) => entry.snapshot.status === "running").length;
  if (runningCount >= MAX_CONCURRENT_RUNNING) {
    return yield* ProcessManagerError.make({
      message: `Maximum concurrent running processes (${MAX_CONCURRENT_RUNNING}) reached; stop an existing process first`,
    });
  }
  yield* pruneExitedProcesses(registry.map);
});

const reserveAndSpawnProcess = (params: {
  readonly spawner: ChildProcessSpawner.ChildProcessSpawner["Service"];
  readonly managerScope: Scope.Scope;
  readonly registry: ProcessRegistry;
  readonly command: string;
  readonly cwd: string;
  readonly displayCwd: string;
  readonly env: Readonly<Record<string, string>> | undefined;
}): Effect.Effect<ManagedProcessHandle, ProcessManagerError> =>
  params.registry.startSemaphore.withPermit(
    Effect.gen(function* () {
      yield* assertStartCapacity(params.registry);
      const id = `proc_${params.registry.nextId}`;
      params.registry.nextId += 1;
      const handle = yield* spawnManagedProcess(params.spawner, params.managerScope, {
        id,
        command: params.command,
        cwd: params.cwd,
        displayCwd: params.displayCwd,
        env: params.env,
      });
      params.registry.map.set(id, handle);
      return handle;
    }),
  );

const startProcess = Effect.fn("ProcessManager.start")(function* (params: StartProcessParams) {
  const { fs, pathService, spawner, managerScope, guard, registry, options } = params;
  if (Str.trim(options.command).length === 0) {
    return yield* ProcessManagerError.make({ message: "command must not be empty" });
  }
  const readyRegex = yield* compileReadyRegex(options.readyPattern);
  const { resolved, display } = yield* resolveProcessCwd({
    fs,
    pathService,
    guard,
    requestedCwd: options.cwd,
  });
  const handle = yield* reserveAndSpawnProcess({
    spawner,
    managerScope,
    registry,
    command: options.command,
    cwd: resolved,
    displayCwd: display,
    env: options.env,
  });

  const readyMatched = yield* waitAfterStart({ handle, readyRegex, options });
  const snapshot = yield* handle.snapshot;
  const read = handle.readFormatted();
  return {
    ...baseStatusFields({ handle, snapshot }),
    command: handle.command,
    cwd: handle.displayCwd,
    readyMatched: Option.getOrUndefined(readyMatched),
    ...read,
  } satisfies StartProcessResult;
});

const readProcess = Effect.fn("ProcessManager.read")(function* (
  processes: Map<string, ManagedProcessHandle>,
  options: ReadProcessOptions,
) {
  const handle = yield* getRequiredProcess({ processes, id: options.id });
  const initial = yield* handle.snapshot;
  const waitMs = clampMs(options.waitMs, 0);
  if (waitMs > 0 && initial.status === "running") {
    const targetCursor = options.cursor ?? initial.nextCursor;
    yield* handle.waitUntil(
      (snapshot) =>
        snapshot.nextCursor > targetCursor ||
        snapshot.revision > initial.revision ||
        snapshot.status === "exited",
      waitMs,
    );
  }
  const snapshot = yield* handle.snapshot;
  const slice = handle.readFormatted({ cursor: options.cursor, tailLines: options.tailLines });
  return { ...baseStatusFields({ handle, snapshot }), ...slice } satisfies ReadProcessResult;
});

const writeProcess = Effect.fn("ProcessManager.write")(function* (
  processes: Map<string, ManagedProcessHandle>,
  options: WriteProcessOptions,
) {
  const handle = yield* getRequiredProcess({ processes, id: options.id });
  const before = yield* handle.snapshot;
  const beforeCursor = before.nextCursor;
  const payload = options.appendNewline === false ? options.input : `${options.input}\n`;
  const bytesWritten = yield* handle
    .writeStdin(payload, { closeStdin: options.closeStdin })
    .pipe(Effect.mapError((error) => ProcessManagerError.make({ message: error.message })));

  const waitMs = clampMs(options.waitMs, DEFAULT_WRITE_WAIT_MS);
  if (waitMs > 0) {
    const gotOutput = yield* handle.waitUntil(
      (snapshot) =>
        snapshot.nextCursor > beforeCursor ||
        snapshot.revision > before.revision ||
        snapshot.status === "exited",
      waitMs,
    );
    const mid = yield* handle.snapshot;
    if (gotOutput && mid.status === "running") {
      yield* Effect.sleep(Duration.millis(Math.min(WRITE_SETTLE_MS, waitMs)));
    }
  }
  const after = yield* handle.snapshot;
  const slice = handle.readFormatted({ cursor: beforeCursor });
  return {
    ...baseStatusFields({ handle, snapshot: after }),
    bytesWritten,
    stdinClosed: after.stdinClosed,
    nextCursor: slice.nextCursor,
    output: slice.output,
  } satisfies WriteProcessResult;
});

const listProcesses = Effect.fnUntraced(function* (
  processes: Map<string, ManagedProcessHandle>,
  options?: ListProcessesOptions,
) {
  const now = yield* Clock.currentTimeMillis;
  const includeExited = options?.includeExited ?? true;
  const entries = yield* snapshotAllProcesses(processes);
  const visible = includeExited
    ? entries
    : Arr.filter(entries, (entry) => entry.snapshot.status === "running");

  return Arr.map(visible, ({ handle, snapshot }): ProcessSummary => ({
    ...baseStatusFields({ handle, snapshot }),
    uptimeMs: (snapshot.exitedAt ?? now) - handle.startedAt,
    cwd: handle.displayCwd,
    command: handle.command,
  }));
});

const stopProcess = Effect.fn("ProcessManager.stop")(function* (
  processes: Map<string, ManagedProcessHandle>,
  options: StopProcessOptions,
) {
  const handle = yield* getRequiredProcess({ processes, id: options.id });
  const before = yield* handle.snapshot;
  const signal = options.signal ?? "SIGTERM";
  const forceAfterMs = clampMs(options.forceAfterMs, DEFAULT_STOP_FORCE_MS);
  const alreadyExited = yield* handle.stop(signal, forceAfterMs);
  const after = yield* handle.snapshot;
  const slice = handle.readFormatted({ cursor: before.nextCursor });
  return {
    ...baseStatusFields({ handle, snapshot: after }),
    alreadyExited,
    nextCursor: slice.nextCursor,
    output: slice.output,
  } satisfies StopProcessResult;
});

const makeProcessManagerService = Effect.fn("ProcessManager.make")(function* () {
  const guard = yield* WorkspaceGuard;
  const fs = yield* FileSystem.FileSystem;
  const pathService = yield* Path.Path;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const managerScope = yield* Effect.scope;
  const startSemaphore = yield* Semaphore.make(1);
  const registry = yield* Effect.acquireRelease(
    Effect.sync((): ProcessRegistry => ({
      map: new Map<string, ManagedProcessHandle>(),
      startSemaphore,
      nextId: 1,
    })),
    (reg) => stopAllManagedProcesses(reg.map),
  );

  return ProcessManager.of({
    start: (options) =>
      startProcess({ fs, pathService, spawner, managerScope, guard, registry, options }),
    read: (options) => readProcess(registry.map, options),
    write: (options) => writeProcess(registry.map, options),
    list: (options) => listProcesses(registry.map, options),
    stop: (options) => stopProcess(registry.map, options),
  });
});

export interface ProcessManagerService {
  readonly start: (
    options: StartProcessOptions,
  ) => Effect.Effect<StartProcessResult, ProcessManagerError>;
  readonly read: (
    options: ReadProcessOptions,
  ) => Effect.Effect<ReadProcessResult, ProcessManagerError>;
  readonly write: (
    options: WriteProcessOptions,
  ) => Effect.Effect<WriteProcessResult, ProcessManagerError>;
  readonly list: (options?: ListProcessesOptions) => Effect.Effect<ReadonlyArray<ProcessSummary>>;
  readonly stop: (
    options: StopProcessOptions,
  ) => Effect.Effect<StopProcessResult, ProcessManagerError>;
}

/** @stability unstable */
export class ProcessManager extends Context.Service<ProcessManager, ProcessManagerService>()(
  "web-agent-harness/process/manager/ProcessManager",
) {
  /** @stability unstable */
  static readonly layer: Layer.Layer<
    ProcessManager,
    never,
    WorkspaceGuard | FileSystem.FileSystem | Path.Path | ChildProcessSpawner.ChildProcessSpawner
  > = Layer.effect(ProcessManager, makeProcessManagerService());
}
