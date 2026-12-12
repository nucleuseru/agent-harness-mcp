import {
  Array as Arr,
  Clock,
  Context,
  DateTime,
  Effect,
  FileSystem,
  Layer,
  Option,
  Path,
  Schema,
  String as Str,
} from "effect";
import { SecureRandom } from "effect/crypto";

import { formatUnknownError } from "../shared/errors";
import { normalizeArtifactLinks } from "./artifacts";
import { WorkspaceGuard } from "./confinement";
import {
  type TaskItem,
  TaskItemSchema,
  type TaskPlan,
  TaskPlanFromString,
  TaskPlanSchema,
  type TaskStatus,
  TaskStatusSchema,
  TaskStoreError,
  type TaskUpdateInput,
} from "./tasks-schema";

export {
  type TaskItem,
  TaskItemSchema,
  type TaskPlan,
  TaskPlanSchema,
  type TaskStatus,
  TaskStatusSchema,
  TaskStoreError,
  type TaskUpdateInput,
};

const TASKS_RELATIVE_PATH = ".harness/tasks.json";
const PROGRESS_RELATIVE_PATH = ".harness/progress.md";
const DEFAULT_PROGRESS_TAIL_LINES = 25;
const MAX_PROGRESS_TAIL_BYTES = 4 * 1024;
const TEMP_SUFFIX_LENGTH = 8;

export interface TaskStoreService {
  readonly readPlan: Effect.Effect<Option.Option<TaskPlan>>;
  readonly setPlan: (input: {
    readonly goal: string;
    readonly scopePaths?: ReadonlyArray<string> | undefined;
    readonly tasks: ReadonlyArray<TaskItem>;
  }) => Effect.Effect<TaskPlan, TaskStoreError>;
  readonly updateTask: (input: TaskUpdateInput) => Effect.Effect<TaskPlan, TaskStoreError>;
  readonly readProgressTail: (maxLines?: number) => Effect.Effect<Option.Option<string>>;
  readonly appendProgress: (
    entry: string,
    artifacts?: ReadonlyArray<string>,
  ) => Effect.Effect<string, TaskStoreError>;
}

const nowIsoString = Effect.map(DateTime.now, (now) => DateTime.formatIso(now));

const normalizeScopePrefix = (raw: string): string => {
  const cleaned = Str.replaceAll("\\", "/")(Str.trim(raw));
  const withoutLeading = Str.replaceAll(/^\.\//gu, "")(cleaned);
  return Str.replaceAll(/\/+$/gu, "")(withoutLeading);
};

const writeAtomicString = Effect.fnUntraced(function* (params: {
  readonly fs: FileSystem.FileSystem;
  readonly pathService: Path.Path;
  readonly targetPath: string;
  readonly content: string;
}): Effect.fn.Return<void, TaskStoreError> {
  const { fs, pathService, targetPath, content } = params;
  const dir = pathService.dirname(targetPath);
  const now = yield* Clock.currentTimeMillis;
  const suffix = Str.slice(0, TEMP_SUFFIX_LENGTH)(SecureRandom.uuidV4Unsafe());
  const tempPath = `${targetPath}.${now}.${suffix}.tmp`;

  yield* fs.makeDirectory(dir, { recursive: true }).pipe(
    Effect.andThen(fs.writeFileString(tempPath, content)),
    Effect.andThen(fs.rename(tempPath, targetPath)),
    Effect.tapError(() => fs.remove(tempPath, { force: true }).pipe(Effect.ignore)),
    Effect.mapError((error) => TaskStoreError.make({ message: formatUnknownError(error) })),
  );
});

const readPlanImpl = (
  fs: FileSystem.FileSystem,
  pathService: Path.Path,
  rootRealPath: string,
): Effect.Effect<Option.Option<TaskPlan>> => {
  const fullPath = pathService.join(rootRealPath, TASKS_RELATIVE_PATH);
  return fs.readFileString(fullPath, "utf8").pipe(
    Effect.flatMap(Schema.decodeUnknownEffect(TaskPlanFromString)),
    Effect.asSome,
    Effect.orElseSucceed(() => Option.none<TaskPlan>()),
  );
};

const persistPlan = Effect.fnUntraced(function* (params: {
  readonly fs: FileSystem.FileSystem;
  readonly pathService: Path.Path;
  readonly rootRealPath: string;
  readonly plan: TaskPlan;
}): Effect.fn.Return<TaskPlan, TaskStoreError> {
  const encoded = yield* Schema.encodeEffect(TaskPlanFromString)(params.plan).pipe(
    Effect.mapError((error) => TaskStoreError.make({ message: formatUnknownError(error) })),
  );
  yield* writeAtomicString({
    fs: params.fs,
    pathService: params.pathService,
    targetPath: params.pathService.join(params.rootRealPath, TASKS_RELATIVE_PATH),
    content: `${encoded}\n`,
  });
  return params.plan;
});

const validateTasks = (tasks: ReadonlyArray<TaskItem>): Effect.Effect<void, TaskStoreError> => {
  const seen = new Set<string>();
  for (const task of tasks) {
    if (Str.trim(task.id).length === 0 || Str.trim(task.title).length === 0) {
      return Effect.fail(TaskStoreError.make({ message: "Task id and title must not be empty" }));
    }
    if (seen.has(task.id)) {
      return Effect.fail(TaskStoreError.make({ message: `Duplicate task id '${task.id}'` }));
    }
    seen.add(task.id);
  }
  return Effect.void;
};

const makeSetPlan = (fs: FileSystem.FileSystem, pathService: Path.Path, rootRealPath: string) =>
  Effect.fn("TaskStore.setPlan")(function* (input: {
    readonly goal: string;
    readonly scopePaths?: ReadonlyArray<string> | undefined;
    readonly tasks: ReadonlyArray<TaskItem>;
  }): Effect.fn.Return<TaskPlan, TaskStoreError> {
    if (Str.trim(input.goal).length === 0) {
      return yield* TaskStoreError.make({ message: "Task goal must not be empty" });
    }
    yield* validateTasks(input.tasks);
    const updatedAt = yield* nowIsoString;
    const scopePaths =
      input.scopePaths === undefined
        ? undefined
        : Arr.filter(
            Arr.map(input.scopePaths, (prefix) => normalizeScopePrefix(prefix)),
            (prefix) => prefix.length > 0,
          );
    const plan: TaskPlan = {
      goal: Str.trim(input.goal),
      ...(scopePaths !== undefined && scopePaths.length > 0 ? { scopePaths } : {}),
      tasks: [...input.tasks],
      updatedAt,
    };
    return yield* persistPlan({ fs, pathService, rootRealPath, plan });
  });

const makeUpdateTask = (fs: FileSystem.FileSystem, pathService: Path.Path, rootRealPath: string) =>
  Effect.fn("TaskStore.updateTask")(function* (
    input: TaskUpdateInput,
  ): Effect.fn.Return<TaskPlan, TaskStoreError> {
    const existing = yield* readPlanImpl(fs, pathService, rootRealPath);
    if (Option.isNone(existing)) {
      return yield* TaskStoreError.make({
        message: "No .harness/tasks.json exists yet; create a plan with task_set first",
      });
    }
    const found = Arr.some(existing.value.tasks, (task) => task.id === input.id);
    if (!found) {
      return yield* TaskStoreError.make({ message: `Unknown task id '${input.id}'` });
    }
    if (input.title !== undefined && Str.trim(input.title).length === 0) {
      return yield* TaskStoreError.make({ message: "Task title must not be empty" });
    }
    const validatedArtifacts = yield* normalizeArtifactLinks(input.artifacts).pipe(
      Effect.mapError((error) => TaskStoreError.make({ message: error.message })),
    );
    const updatedAt = yield* nowIsoString;
    const updatedTasks = Arr.map(existing.value.tasks, (task): TaskItem => {
      if (task.id !== input.id) {
        return task;
      }
      const nextVerify = input.verify ?? task.verify;
      const mergedArtifacts = Arr.dedupe([...(task.artifacts ?? []), ...validatedArtifacts]);
      return {
        id: task.id,
        title: input.title === undefined ? task.title : Str.trim(input.title),
        status: input.status ?? task.status,
        ...(nextVerify === undefined ? {} : { verify: nextVerify }),
        ...(mergedArtifacts.length === 0 ? {} : { artifacts: mergedArtifacts }),
      };
    });
    return yield* persistPlan({
      fs,
      pathService,
      rootRealPath,
      plan: { ...existing.value, tasks: updatedTasks, updatedAt },
    });
  });

const makeReadProgressTail =
  (fs: FileSystem.FileSystem, pathService: Path.Path, rootRealPath: string) =>
  (maxLines = DEFAULT_PROGRESS_TAIL_LINES): Effect.Effect<Option.Option<string>> => {
    const fullPath = pathService.join(rootRealPath, PROGRESS_RELATIVE_PATH);
    return fs.readFileString(fullPath, "utf8").pipe(
      Effect.map((content) => {
        const lines = Arr.filter(Str.split("\n")(Str.trim(content)), (line) => line.length > 0);
        if (lines.length === 0) {
          return Option.none<string>();
        }
        const tail = Arr.join(Arr.takeRight(lines, Math.max(1, maxLines)), "\n");
        const capped =
          tail.length > MAX_PROGRESS_TAIL_BYTES
            ? `...${Str.slice(tail.length - MAX_PROGRESS_TAIL_BYTES)(tail)}`
            : tail;
        return Option.some(capped);
      }),
      Effect.orElseSucceed(() => Option.none<string>()),
    );
  };

const makeAppendProgress = (
  fs: FileSystem.FileSystem,
  pathService: Path.Path,
  rootRealPath: string,
) =>
  Effect.fn("TaskStore.appendProgress")(function* (
    entry: string,
    artifacts?: ReadonlyArray<string>,
  ): Effect.fn.Return<string, TaskStoreError> {
    const trimmed = Str.trim(entry);
    if (trimmed.length === 0) {
      return yield* TaskStoreError.make({ message: "Progress entry must not be empty" });
    }
    const validatedArtifacts = yield* normalizeArtifactLinks(artifacts).pipe(
      Effect.mapError((error) => TaskStoreError.make({ message: error.message })),
    );
    const timestamp = yield* nowIsoString;
    const artifactSuffix =
      validatedArtifacts.length === 0 ? "" : ` [artifacts: ${Arr.join(validatedArtifacts, ", ")}]`;
    const line = `- [${timestamp}] ${Str.replaceAll(/\r?\n/gu, " ")(trimmed)}${artifactSuffix}\n`;
    const fullPath = pathService.join(rootRealPath, PROGRESS_RELATIVE_PATH);
    const dir = pathService.dirname(fullPath);

    yield* fs.makeDirectory(dir, { recursive: true }).pipe(
      Effect.andThen(fs.writeFileString(fullPath, line, { flag: "a" })),
      Effect.mapError((error) => TaskStoreError.make({ message: formatUnknownError(error) })),
    );
    return Str.trim(line);
  });

/**
 * Manages structured `.harness/tasks.json` plans and append-only `.harness/progress.md` logs.
 *
 * @stability unstable
 */
export class TaskStore extends Context.Service<TaskStore, TaskStoreService>()(
  "web-agent-harness/workspace/tasks/TaskStore",
) {
  /** @stability unstable */
  static readonly layer: Layer.Layer<
    TaskStore,
    never,
    FileSystem.FileSystem | Path.Path | WorkspaceGuard
  > = Layer.effect(
    TaskStore,
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const pathService = yield* Path.Path;
      const guard = yield* WorkspaceGuard;
      const root = guard.rootRealPath;
      return TaskStore.of({
        readPlan: readPlanImpl(fs, pathService, root),
        setPlan: makeSetPlan(fs, pathService, root),
        updateTask: makeUpdateTask(fs, pathService, root),
        readProgressTail: makeReadProgressTail(fs, pathService, root),
        appendProgress: makeAppendProgress(fs, pathService, root),
      });
    }),
  );
}
