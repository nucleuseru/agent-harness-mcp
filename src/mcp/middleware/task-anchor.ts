import {
  Array as Arr,
  Context,
  Effect,
  Layer,
  Option,
  Predicate,
  Ref,
  Result,
  String as Str,
} from "effect";

import {
  DEFAULT_RESOLVED_CONFIG,
  type ResolvedHarnessConfig,
  WorkspaceConfig,
} from "../../workspace/config";
import {
  type TaskItem,
  type TaskPlan,
  TaskStore,
  type TaskStoreService,
} from "../../workspace/tasks";
import { normalizeEditPath } from "./loop-guard";

const MAX_FOOTER_BYTES = 250;
const utf8Encoder = new TextEncoder();
const utf8Decoder = new TextDecoder();

const MUTATING_TOOLS: ReadonlyArray<string> = [
  "write",
  "edit",
  "multi_edit",
  "move_file",
  "delete_file",
  "bash",
  "process_start",
];

const FILE_MUTATION_TOOLS: ReadonlyArray<string> = [
  "write",
  "edit",
  "multi_edit",
  "move_file",
  "delete_file",
];

export interface TaskAnchorInput {
  readonly tool: string;
  readonly params: unknown;
  readonly output: string;
  readonly failed: boolean;
  readonly rootRealPath: string;
}

export interface TaskAnchorService {
  readonly afterCall: (input: TaskAnchorInput) => Effect.Effect<Option.Option<string>>;
}

const truncateUtf8 = (text: string, maxBytes: number): string => {
  const bytes = utf8Encoder.encode(text);
  if (bytes.byteLength <= maxBytes) {
    return text;
  }
  const ellipsis = "...";
  const budget = Math.max(0, maxBytes - ellipsis.length);
  const sliced = Str.replaceAll(/\uFFFD+$/gu, "")(utf8Decoder.decode(bytes.slice(0, budget)));
  return `${sliced}${ellipsis}`;
};

const targetFilePaths = (
  tool: string,
  params: unknown,
  rootRealPath: string,
): ReadonlyArray<string> => {
  if (!Arr.contains(FILE_MUTATION_TOOLS, tool) || !Predicate.isObject(params)) {
    return [];
  }
  const direct: Array<string> = [];
  for (const key of ["path", "source", "destination"] as const) {
    const val = params[key];
    if (Predicate.isString(val)) {
      direct.push(normalizeEditPath({ path: val, rootRealPath }));
    }
  }
  const files = Arr.isArray(params["files"]) ? params["files"] : [];
  const nested = Arr.filterMap(files, (entry) =>
    Predicate.isObject(entry) && Predicate.isString(entry["path"])
      ? Result.succeed(normalizeEditPath({ path: entry["path"], rootRealPath }))
      : Result.failVoid,
  );
  return Arr.dedupe([...direct, ...nested]);
};

const isWithinScope = (path: string, scopePaths: ReadonlyArray<string>): boolean =>
  Arr.some(scopePaths, (prefix) => {
    if (Str.trim(prefix) === "." || Str.trim(prefix) === "./") {
      return true;
    }
    const clean = normalizeEditPath(prefix);
    return clean.length > 0 && (path === clean || Str.startsWith(`${clean}/`)(path));
  });

const scopeDriftNotice = (input: TaskAnchorInput, plan: TaskPlan): Option.Option<string> => {
  const scopePaths = plan.scopePaths;
  if (input.failed || scopePaths === undefined || scopePaths.length === 0) {
    return Option.none();
  }
  const touched = targetFilePaths(input.tool, input.params, input.rootRealPath);
  const outside = Arr.filter(touched, (path) => !isWithinScope(path, scopePaths));
  if (outside.length === 0) {
    return Option.none();
  }
  const list = Arr.join(outside, ", ");
  const scopes = Arr.join(scopePaths, ", ");
  return Option.some(
    truncateUtf8(
      `[Task scope] Modified '${list}' outside scopePaths (${scopes}).`,
      MAX_FOOTER_BYTES,
    ),
  );
};

const formatActiveTaskFooter = (plan: TaskPlan): Option.Option<string> => {
  const active = Arr.filter(
    plan.tasks,
    (task) => task.status === "in_progress" || task.status === "pending",
  );
  if (active.length === 0) {
    return Option.none();
  }
  const primary: TaskItem | undefined =
    Option.getOrUndefined(Arr.findFirst(active, (task) => task.status === "in_progress")) ??
    active[0];
  if (primary === undefined) {
    return Option.none();
  }
  const remaining = active.length - 1;
  const suffix = remaining > 0 ? ` (+${remaining} more)` : "";
  const raw = `[Active task] Goal: ${plan.goal} | ${primary.id} (${primary.status}): ${primary.title}${suffix}`;
  return Option.some(truncateUtf8(raw, MAX_FOOTER_BYTES));
};

const isFailedVerify = (input: TaskAnchorInput): boolean =>
  input.tool === "verify" && (input.failed || Str.startsWith("Verification FAIL")(input.output));

const makeAfterCall = (deps: {
  readonly taskStore: TaskStoreService;
  readonly config: ResolvedHarnessConfig;
  readonly counterRef: Ref.Ref<number>;
}) =>
  Effect.fnUntraced(function* (input: TaskAnchorInput): Effect.fn.Return<Option.Option<string>> {
    const planOption = yield* deps.taskStore.readPlan;
    if (Option.isNone(planOption)) {
      return Option.none();
    }
    const plan = planOption.value;
    const notices: Array<string> = [];

    const scopeNotice = scopeDriftNotice(input, plan);
    if (Option.isSome(scopeNotice)) {
      notices.push(scopeNotice.value);
    }

    if (deps.config.taskAnchorEnabled) {
      const footer = formatActiveTaskFooter(plan);
      if (Option.isSome(footer)) {
        const failedVerify = isFailedVerify(input);
        const isMutating = !input.failed && Arr.contains(MUTATING_TOOLS, input.tool);
        const shouldEmit = yield* Ref.modify(deps.counterRef, (count) => {
          if (failedVerify) {
            return [true, 0] as const;
          }
          if (!isMutating) {
            return [false, count] as const;
          }
          const next = count + 1;
          return next >= deps.config.taskAnchorCadence
            ? ([true, 0] as const)
            : ([false, next] as const);
        });
        if (shouldEmit) {
          notices.push(footer.value);
        }
      }
    }

    return notices.length === 0 ? Option.none() : Option.some(Arr.join(notices, "\n"));
  });

/**
 * Periodically appends a compact <= 250-byte `[Active task]` footer and optional `[Task scope]`
 * drift notices when `.harness/tasks.json` exists with pending work.
 *
 * @stability unstable
 */
export class TaskAnchor extends Context.Service<TaskAnchor, TaskAnchorService>()(
  "web-agent-harness/mcp/middleware/task-anchor/TaskAnchor",
) {
  /** @stability unstable */
  static readonly layer: Layer.Layer<TaskAnchor, never, TaskStore> = Layer.effect(
    TaskAnchor,
    Effect.gen(function* () {
      const taskStore = yield* TaskStore;
      const maybeConfig = yield* Effect.serviceOption(WorkspaceConfig);
      const config = Option.getOrElse(maybeConfig, () => DEFAULT_RESOLVED_CONFIG);
      const counterRef = yield* Ref.make(0);
      return TaskAnchor.of({
        afterCall: makeAfterCall({ taskStore, config, counterRef }),
      });
    }),
  );
}
