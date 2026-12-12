import {
  Array as Arr,
  Clock,
  Effect,
  type FileSystem,
  Option,
  Order,
  type Path,
  type Semaphore,
} from "effect";

import type { WorkspaceGuard } from "../workspace/confinement";
import {
  clampMs,
  type ListProcessesOptions,
  ProcessManagerError,
  type ProcessSummary,
  type ReadProcessOptions,
  type ReadProcessResult,
  type StartProcessOptions,
} from "./format";
import type { ManagedProcessHandle, ProcessSnapshot } from "./handle";

const MAX_EXITED_RETAINED = 20;
const DEFAULT_START_WAIT_MS = 1_000;
const DEFAULT_READY_TIMEOUT_MS = 15_000;
const SHUTDOWN_GRACE_MS = 2_000;

export interface ProcessRegistry {
  readonly map: Map<string, ManagedProcessHandle>;
  readonly startSemaphore: Semaphore.Semaphore;
  nextId: number;
}

interface HandleWithSnapshot {
  readonly handle: ManagedProcessHandle;
  readonly snapshot: ProcessSnapshot;
}

const byExitTimestamp: Order.Order<HandleWithSnapshot> = Order.mapInput(
  Order.Number,
  (entry) => entry.snapshot.exitedAt ?? entry.handle.startedAt,
);

/** @stability unstable */
export const resolveProcessCwd = Effect.fnUntraced(function* (params: {
  readonly fs: FileSystem.FileSystem;
  readonly pathService: Path.Path;
  readonly guard: WorkspaceGuard["Service"];
  readonly requestedCwd: string | undefined;
}) {
  const { fs, pathService, guard, requestedCwd } = params;
  const target = requestedCwd ?? ".";
  const resolved = yield* guard
    .resolveContainedPath(target)
    .pipe(Effect.mapError((error) => ProcessManagerError.make({ message: error.message })));

  const stats = yield* fs.stat(resolved).pipe(
    Effect.mapError((error) =>
      ProcessManagerError.make({
        message: `Failed to stat working directory '${target}': ${String(error)}`,
      }),
    ),
  );

  if (stats.type !== "Directory") {
    return yield* ProcessManagerError.make({
      message: `Working directory '${target}' is not a directory`,
    });
  }

  const relative = pathService.relative(guard.rootRealPath, resolved);
  return { resolved, display: relative === "" ? "." : relative };
});

export const snapshotAllProcesses = (
  processes: Map<string, ManagedProcessHandle>,
): Effect.Effect<ReadonlyArray<HandleWithSnapshot>> =>
  Effect.forEach(
    [...processes.values()],
    (handle) => handle.snapshot.pipe(Effect.map((snapshot) => ({ handle, snapshot }))),
    { concurrency: "unbounded" },
  );

export const pruneExitedProcesses = Effect.fnUntraced(function* (
  processes: Map<string, ManagedProcessHandle>,
) {
  const entries = yield* snapshotAllProcesses(processes);
  const exited: Array<HandleWithSnapshot> = Arr.sort(
    Arr.filter(entries, (entry) => entry.snapshot.status === "exited"),
    byExitTimestamp,
  );

  while (exited.length >= MAX_EXITED_RETAINED) {
    const oldest = exited.shift();
    if (oldest !== undefined) {
      processes.delete(oldest.handle.id);
      yield* oldest.handle.closeScope;
    }
  }
});

export const getRequiredProcess = (params: {
  readonly processes: Map<string, ManagedProcessHandle>;
  readonly id: string;
}): Effect.Effect<ManagedProcessHandle, ProcessManagerError> => {
  const handle = params.processes.get(params.id);
  return handle === undefined
    ? Effect.fail(ProcessManagerError.make({ message: `Unknown process id '${params.id}'` }))
    : Effect.succeed(handle);
};

export const stopAllManagedProcesses = (processes: Map<string, ManagedProcessHandle>) =>
  Effect.forEach([...processes.values()], (handle) => handle.stop("SIGTERM", SHUTDOWN_GRACE_MS), {
    concurrency: "unbounded",
  }).pipe(Effect.asVoid);

export const waitAfterStart = Effect.fnUntraced(function* (params: {
  readonly handle: ManagedProcessHandle;
  readonly readyRegex: Option.Option<RegExp>;
  readonly options: StartProcessOptions;
}) {
  const { handle, readyRegex, options } = params;
  if (Option.isSome(readyRegex)) {
    const regex = readyRegex.value;
    const timeoutMs = clampMs(options.readyTimeoutMs, DEFAULT_READY_TIMEOUT_MS);
    yield* handle.waitUntil(
      (snapshot) => handle.buffer.matchesPattern(regex) || snapshot.status === "exited",
      timeoutMs,
    );
    return Option.some(handle.buffer.matchesPattern(regex));
  }
  const waitMs = clampMs(options.waitMs, DEFAULT_START_WAIT_MS);
  if (waitMs > 0) {
    yield* handle.waitUntil((snapshot) => snapshot.status === "exited", waitMs);
  }
  return Option.none<boolean>();
});

export const baseStatusFields = (params: HandleWithSnapshot) => ({
  id: params.handle.id,
  pid: params.handle.pid,
  status: params.snapshot.status,
  exitCode: params.snapshot.exitCode,
  signal: params.snapshot.signal,
});

export const readManagedProcess = Effect.fn("ProcessManager.read")(function* (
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

export const listManagedProcesses = Effect.fnUntraced(function* (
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
