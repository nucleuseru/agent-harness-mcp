// @effect-diagnostics-next-line nodeBuiltinImport:off
import { createHash } from "node:crypto";

import {
  Array as Arr,
  Context,
  Effect,
  Layer,
  Option,
  Order,
  Predicate,
  Record as Rec,
  Ref,
  Result,
  String as Str,
} from "effect";

const LOOP_WINDOW = 12;
const NUDGE_REPEATS = 3;
const BREAK_REPEATS = 5;
const EDIT_STREAK_LIMIT = 4;
const CROSS_FILE_EDIT_LIMIT = 6;

const POLLING_TOOLS: ReadonlyArray<string> = ["process_read", "process_list"];
const EDIT_TOOLS: ReadonlyArray<string> = ["edit", "multi_edit", "write"];

/** @stability unstable */
export interface LoopCall {
  readonly tool: string;
  readonly args: unknown;
  readonly output: string;
  readonly failed: boolean;
  readonly rootRealPath?: string | undefined;
}

/** @stability unstable */
export interface LoopPreCheck {
  readonly tool: string;
  readonly args: unknown;
}

/** @stability unstable */
export interface LoopVerdict {
  readonly level: "none" | "nudge" | "break";
  readonly message: string;
}

interface WindowEntry {
  readonly callKey: string;
  readonly fullKey: string;
}

interface LoopState {
  readonly window: ReadonlyArray<WindowEntry>;
  readonly editStreaks: Readonly<Record<string, number>>;
  readonly unverifiedEdits: number;
  readonly editedFilesSinceVerify: ReadonlyArray<string>;
}

const NONE: LoopVerdict = { level: "none", message: "" };

const byKey = Order.mapInput(Order.String, (entry: readonly [string, unknown]) => entry[0]);

const canonicalize = (value: unknown): string => {
  if (Arr.isArray(value)) {
    return `[${Arr.join(Arr.map(value, canonicalize), ",")}]`;
  }
  if (Predicate.isObject(value)) {
    const entries = Arr.sort(
      Arr.filter(Rec.toEntries(value), (entry) => entry[1] !== undefined),
      byKey,
    );
    return `{${Arr.join(
      Arr.map(entries, (entry) => `${entry[0]}:${canonicalize(entry[1])}`),
      ",",
    )}}`;
  }
  return typeof value === "string" ? `"${value}"` : String(value);
};

const sha256 = (text: string): string => createHash("sha256").update(text).digest("hex");

const normalizeOutput = (output: string): string => Str.trim(Str.replaceAll(/\s+/gu, " ")(output));

const callKeyFor = (tool: string, args: unknown): string => `${tool}|${canonicalize(args)}`;

const entryFor = (call: LoopCall): WindowEntry => {
  const callKey = callKeyFor(call.tool, call.args);
  const fullKey = `${callKey}|${call.failed ? "E" : "O"}|${sha256(normalizeOutput(call.output))}`;
  return { callKey, fullKey };
};

const pathsFromRecord = (record: Readonly<Record<string, unknown>>): ReadonlyArray<string> => {
  const direct = Predicate.isString(record["path"]) ? [record["path"]] : [];
  const files = Arr.isArray(record["files"]) ? record["files"] : [];
  const nested = Arr.filterMap(files, (file) =>
    Predicate.isObject(file) && Predicate.isString(file["path"])
      ? Result.succeed(file["path"])
      : Result.failVoid,
  );
  return [...direct, ...nested];
};

export type NormalizeEditPathInput =
  | string
  | { readonly path: string; readonly rootRealPath?: string | undefined };

export const normalizeEditPath = (input: NormalizeEditPathInput): string => {
  const raw = typeof input === "string" ? input : input.path;
  const rootRealPath = typeof input === "string" ? undefined : input.rootRealPath;
  const slashes = Str.replaceAll("\\", "/")(raw);
  const rootPrefix =
    rootRealPath === undefined
      ? undefined
      : `${Str.replaceAll(/\/+$/gu, "")(Str.replaceAll("\\", "/")(rootRealPath))}/`;
  const relative =
    rootPrefix !== undefined && Str.startsWith(rootPrefix)(slashes)
      ? Str.slice(rootPrefix.length)(slashes)
      : slashes;
  const stack: Array<string> = [];
  for (const segment of Str.split("/")(relative)) {
    if (segment.length === 0 || segment === ".") {
      continue;
    }
    if (segment === ".." && stack.length > 0 && stack.at(-1) !== "..") {
      stack.pop();
    } else {
      stack.push(segment);
    }
  }
  return Arr.join(stack, "/");
};

const editedPathsFromArgs = (
  tool: string,
  args: unknown,
  rootRealPath?: string,
): ReadonlyArray<string> =>
  Arr.contains(EDIT_TOOLS, tool) && Predicate.isObject(args)
    ? Arr.map(pathsFromRecord(args), (path) => normalizeEditPath({ path, rootRealPath }))
    : [];

const editedPaths = (call: LoopCall): ReadonlyArray<string> =>
  editedPathsFromArgs(call.tool, call.args, call.rootRealPath);

const isPassingVerify = (call: LoopCall): boolean =>
  call.tool === "verify" && !call.failed && Str.startsWith("Verification PASS")(call.output);

const repeatMessage = (repeats: number): string =>
  `[Loop guard] This exact call has run ${repeats} times with identical results. Change your approach (different arguments, a different tool, or re-read the code) instead of repeating it.`;

const breakMessage = (tool: string, repeats: number): string =>
  `Loop guard tripped: '${tool}' was called ${repeats} times with identical arguments and results. Stop repeating it and choose a different strategy.`;

const streakMessage = (path: string): string =>
  `[Loop guard] '${path}' has been edited ${EDIT_STREAK_LIMIT}+ times without a passing verify. Run verify and inspect the failure before editing it again.`;

const crossFileStreakMessage = (edits: number, fileCount: number): string =>
  `[Loop guard] ${edits} file edits across ${fileCount} file(s) without a passing verify. Run verify now to catch regressions before making more edits.`;

const streakPathFor = (state: LoopState, call: LoopCall): string | undefined =>
  Option.getOrUndefined(
    Arr.findFirst(editedPaths(call), (path) => (state.editStreaks[path] ?? 0) >= EDIT_STREAK_LIMIT),
  );

const evaluateBefore = (state: LoopState, pre: LoopPreCheck): LoopVerdict => {
  if (Arr.contains(POLLING_TOOLS, pre.tool)) {
    return NONE;
  }
  const requiredPrior = BREAK_REPEATS - 1;
  if (state.window.length < requiredPrior) {
    return NONE;
  }
  const incomingKey = callKeyFor(pre.tool, pre.args);
  const trailing = Arr.takeRight(state.window, requiredPrior);
  const firstFull = trailing[0]?.fullKey;
  const allIdentical =
    firstFull !== undefined &&
    Arr.every(trailing, (entry) => entry.callKey === incomingKey && entry.fullKey === firstFull);
  return allIdentical ? { level: "break", message: breakMessage(pre.tool, BREAK_REPEATS) } : NONE;
};

const evaluate = (state: LoopState, call: LoopCall, entry: WindowEntry): LoopVerdict => {
  if (Arr.contains(POLLING_TOOLS, call.tool)) {
    return NONE;
  }
  const repeats = Arr.filter(state.window, (item) => item.fullKey === entry.fullKey).length;
  if (repeats >= BREAK_REPEATS) {
    return { level: "break", message: breakMessage(call.tool, repeats) };
  }
  if (repeats >= NUDGE_REPEATS) {
    return { level: "nudge", message: repeatMessage(repeats) };
  }
  const streakPath = streakPathFor(state, call);
  if (streakPath !== undefined) {
    return { level: "nudge", message: streakMessage(streakPath) };
  }
  if (
    !call.failed &&
    Arr.contains(EDIT_TOOLS, call.tool) &&
    state.unverifiedEdits >= CROSS_FILE_EDIT_LIMIT
  ) {
    return {
      level: "nudge",
      message: crossFileStreakMessage(
        state.unverifiedEdits,
        Math.max(1, state.editedFilesSinceVerify.length),
      ),
    };
  }
  return NONE;
};

const nextState = (state: LoopState, call: LoopCall, entry: WindowEntry): LoopState => {
  const window = Arr.takeRight([...state.window, entry], LOOP_WINDOW);
  if (isPassingVerify(call)) {
    return { window, editStreaks: {}, unverifiedEdits: 0, editedFilesSinceVerify: [] };
  }
  const streaks: Record<string, number> = { ...state.editStreaks };
  let unverifiedEdits = state.unverifiedEdits;
  const editedFiles = new Set(state.editedFilesSinceVerify);
  if (!call.failed && Arr.contains(EDIT_TOOLS, call.tool)) {
    const paths = editedPaths(call);
    unverifiedEdits += 1;
    for (const path of paths) {
      streaks[path] = (streaks[path] ?? 0) + 1;
      editedFiles.add(path);
    }
  }
  return {
    window,
    editStreaks: streaks,
    unverifiedEdits,
    editedFilesSinceVerify: [...editedFiles],
  };
};

/**
 * Tracks recent tool calls and steers the model away from doom loops: a nudge at 3 identical
 * calls (or 4 edits to one file / 6 edits across files without a passing verify) and a hard break at 5.
 *
 * @stability unstable
 */
export class LoopGuard extends Context.Service<
  LoopGuard,
  {
    readonly checkBefore: (pre: LoopPreCheck) => Effect.Effect<LoopVerdict>;
    readonly record: (call: LoopCall) => Effect.Effect<LoopVerdict>;
  }
>()("web-agent-harness/mcp/middleware/loop-guard/LoopGuard") {
  /** @stability unstable */
  static readonly layer = Layer.effect(
    LoopGuard,
    Effect.gen(function* () {
      const ref = yield* Ref.make<LoopState>({
        window: [],
        editStreaks: {},
        unverifiedEdits: 0,
        editedFilesSinceVerify: [],
      });
      const checkBefore = (pre: LoopPreCheck): Effect.Effect<LoopVerdict> =>
        Ref.get(ref).pipe(Effect.map((state) => evaluateBefore(state, pre)));
      const record = (call: LoopCall): Effect.Effect<LoopVerdict> =>
        Ref.modify(ref, (state) => {
          const entry = entryFor(call);
          const next = nextState(state, call, entry);
          return [evaluate(next, call, entry), next];
        });
      return LoopGuard.of({ checkBefore, record });
    }),
  );
}
