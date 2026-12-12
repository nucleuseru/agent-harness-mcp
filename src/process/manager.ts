import {
  Array as Arr,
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

import { WorkspaceConfig } from "../workspace/config";
import { WorkspaceGuard } from "../workspace/confinement";
import { CommandSandbox, type CommandSandboxService } from "../workspace/sandbox";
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
  listManagedProcesses,
  type ProcessRegistry,
  pruneExitedProcesses,
  readManagedProcess,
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
  readonly sandbox: Option.Option<CommandSandboxService>;
  readonly envAllowlist: ReadonlyArray<string>;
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
  readonly execCommand: string;
  readonly cwd: string;
  readonly displayCwd: string;
  readonly env: Readonly<Record<string, string>> | undefined;
  readonly envAllowlist: ReadonlyArray<string>;
}): Effect.Effect<ManagedProcessHandle, ProcessManagerError> =>
  params.registry.startSemaphore.withPermit(
    Effect.gen(function* () {
      yield* assertStartCapacity(params.registry);
      const id = `proc_${params.registry.nextId}`;
      params.registry.nextId += 1;
      const handle = yield* spawnManagedProcess(params.spawner, params.managerScope, {
        id,
        command: params.command,
        execCommand: params.execCommand,
        cwd: params.cwd,
        displayCwd: params.displayCwd,
        env: params.env,
        envAllowlist: params.envAllowlist,
      });
      params.registry.map.set(id, handle);
      return handle;
    }),
  );

const startProcess = Effect.fn("ProcessManager.start")(function* (params: StartProcessParams) {
  const {
    fs,
    pathService,
    spawner,
    managerScope,
    guard,
    registry,
    options,
    sandbox,
    envAllowlist,
  } = params;
  if (Str.trim(options.command).length === 0) {
    return yield* ProcessManagerError.make({ message: "command must not be empty" });
  }
  const execCommand = Option.isSome(sandbox)
    ? yield* sandbox.value
        .prepareCommand(options.command)
        .pipe(Effect.mapError((error) => ProcessManagerError.make({ message: error.message })))
    : options.command;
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
    execCommand,
    cwd: resolved,
    displayCwd: display,
    env: options.env,
    envAllowlist,
  });
  const readyMatched = yield* waitAfterStart({ handle, readyRegex, options });
  const snapshot = yield* handle.snapshot;
  return {
    ...baseStatusFields({ handle, snapshot }),
    command: handle.command,
    cwd: handle.displayCwd,
    readyMatched: Option.getOrUndefined(readyMatched),
    ...handle.readFormatted(),
  } satisfies StartProcessResult;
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
  const sandbox = yield* Effect.serviceOption(CommandSandbox);
  const config = yield* Effect.serviceOption(WorkspaceConfig);
  const envAllowlist = Option.isSome(config) ? config.value.bashEnvAllowlist : [];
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
      startProcess({
        fs,
        pathService,
        spawner,
        managerScope,
        guard,
        registry,
        options,
        sandbox,
        envAllowlist,
      }),
    read: (options) => readManagedProcess(registry.map, options),
    write: (options) => writeProcess(registry.map, options),
    list: (options) => listManagedProcesses(registry.map, options),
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
