import {
  Array as Arr,
  Effect,
  type FileSystem,
  Number as Num,
  Option,
  Order,
  type Path,
  Schema,
  String as Str,
} from "effect";

export class EvalError extends Schema.TaggedError<EvalError>()("EvalError", {
  message: Schema.String,
}) {}

export const TraceRecordSchema = Schema.Struct({
  timestamp: Schema.String,
  sessionPrefix: Schema.String,
  tool: Schema.String,
  argDigest: Schema.String,
  durationMs: Schema.Number,
  rawBytes: Schema.Number,
  outputBytes: Schema.Number,
  isError: Schema.Boolean,
  loopLevel: Schema.Literals(["none", "nudge", "break"]),
  mutated: Schema.optional(Schema.Boolean),
  scopeDrift: Schema.optional(Schema.Boolean),
  passedVerify: Schema.optional(Schema.Boolean),
});

export type TraceRecord = typeof TraceRecordSchema.Type;
const TraceRecordFromString = Schema.fromJsonString(TraceRecordSchema);

export interface EvalTaskResult {
  readonly taskId: string;
  readonly category: string;
  readonly passed: boolean;
  readonly toolCalls: number;
  readonly errorOrLoopCalls: number;
  readonly retryRate: number;
  readonly totalMcpBytes: number;
  readonly mutatingCalls: number;
  readonly scopeDriftCalls: number;
  readonly scopeCreepRate: number;
  readonly unverifiedStop: boolean;
}

export interface EvalSuiteSummary {
  readonly taskAnchorEnabled: boolean;
  readonly taskCount: number;
  readonly testPassRate: number;
  readonly toolCallsPerSolve: number;
  readonly retryRate: number;
  readonly totalMcpBytes: number;
  readonly scopeCreepRate: number;
  readonly unverifiedStopRate: number;
  readonly results: ReadonlyArray<EvalTaskResult>;
}

const safeRatio = (num: number, denom: number): number =>
  Option.getOrElse(Num.divide(num, denom), () => 0);

const scoreTraceRecords = (params: {
  readonly taskId: string;
  readonly category: string;
  readonly passed: boolean;
  readonly expectMutating: boolean;
  readonly records: ReadonlyArray<TraceRecord>;
}): EvalTaskResult => {
  const { taskId, category, passed, expectMutating, records } = params;
  const toolCalls = records.length;
  const errorOrLoopCalls = Arr.filter(records, (r) => r.isError || r.loopLevel !== "none").length;
  const totalMcpBytes = Arr.reduce(records, 0, (acc, r) => acc + r.outputBytes);
  const mutatingCalls = Arr.filter(records, (r) => r.mutated === true).length;
  const scopeDriftCalls = Arr.filter(records, (r) => r.scopeDrift === true).length;

  let dirtySinceVerify = false;
  for (const record of records) {
    if (record.mutated === true) {
      dirtySinceVerify = true;
    } else if (record.passedVerify === true) {
      dirtySinceVerify = false;
    }
  }

  return {
    taskId,
    category,
    passed,
    toolCalls,
    errorOrLoopCalls,
    retryRate: safeRatio(errorOrLoopCalls, toolCalls),
    totalMcpBytes,
    mutatingCalls,
    scopeDriftCalls,
    scopeCreepRate: safeRatio(scopeDriftCalls, mutatingCalls),
    unverifiedStop: expectMutating && dirtySinceVerify,
  };
};

/** @stability unstable */
export const readWorkspaceTraces = Effect.fn("EvalMetrics.readTraces")(function* (params: {
  readonly fs: FileSystem.FileSystem;
  readonly pathService: Path.Path;
  readonly workspaceDir: string;
}): Effect.fn.Return<ReadonlyArray<TraceRecord>> {
  const traceDir = params.pathService.join(params.workspaceDir, ".harness", "traces");
  const exists = yield* params.fs.exists(traceDir).pipe(Effect.orElseSucceed(() => false));
  if (!exists) {
    return [];
  }
  const entries = yield* params.fs
    .readDirectory(traceDir)
    .pipe(Effect.orElseSucceed((): ReadonlyArray<string> => []));
  const jsonlFiles = Arr.sort(Arr.filter(entries, Str.endsWith(".jsonl")), Order.String);
  const all: Array<TraceRecord> = [];
  for (const file of jsonlFiles) {
    const raw = yield* params.fs
      .readFileString(params.pathService.join(traceDir, file), "utf8")
      .pipe(Effect.orElseSucceed(() => ""));
    for (const line of Arr.filter(Str.split("\n")(Str.trim(raw)), (l) => l.length > 0)) {
      const parsed = yield* Schema.decodeEffect(TraceRecordFromString)(line).pipe(Effect.option);
      if (Option.isSome(parsed)) {
        all.push(parsed.value);
      }
    }
  }
  return all;
});

/** @stability unstable */
export const scoreTaskFromTraces = Effect.fn("EvalMetrics.scoreTask")(function* (params: {
  readonly fs: FileSystem.FileSystem;
  readonly pathService: Path.Path;
  readonly workspaceDir: string;
  readonly taskId: string;
  readonly category: string;
  readonly passed: boolean;
  readonly expectMutating: boolean;
}): Effect.fn.Return<EvalTaskResult> {
  const records = yield* readWorkspaceTraces({
    fs: params.fs,
    pathService: params.pathService,
    workspaceDir: params.workspaceDir,
  });
  return scoreTraceRecords({
    taskId: params.taskId,
    category: params.category,
    passed: params.passed,
    expectMutating: params.expectMutating,
    records,
  });
});

/** @stability unstable */
export const aggregateSuiteMetrics = (params: {
  readonly taskAnchorEnabled: boolean;
  readonly results: ReadonlyArray<EvalTaskResult>;
}): EvalSuiteSummary => {
  const { taskAnchorEnabled, results } = params;
  const count = results.length;
  if (count === 0) {
    return {
      taskAnchorEnabled,
      taskCount: 0,
      testPassRate: 0,
      toolCallsPerSolve: 0,
      retryRate: 0,
      totalMcpBytes: 0,
      scopeCreepRate: 0,
      unverifiedStopRate: 0,
      results,
    };
  }
  const passedCount = Arr.filter(results, (r) => r.passed).length;
  const totalCalls = Arr.reduce(results, 0, (acc, r) => acc + r.toolCalls);
  const totalErrorCalls = Arr.reduce(results, 0, (acc, r) => acc + r.errorOrLoopCalls);
  const totalMcpBytes = Arr.reduce(results, 0, (acc, r) => acc + r.totalMcpBytes);
  const totalMutating = Arr.reduce(results, 0, (acc, r) => acc + r.mutatingCalls);
  const totalScopeDrift = Arr.reduce(results, 0, (acc, r) => acc + r.scopeDriftCalls);
  const unverifiedStops = Arr.filter(results, (r) => r.unverifiedStop).length;
  const mutatingTasks = Arr.filter(results, (r) => r.mutatingCalls > 0).length;

  return {
    taskAnchorEnabled,
    taskCount: count,
    testPassRate: safeRatio(passedCount, count),
    toolCallsPerSolve: safeRatio(totalCalls, count),
    retryRate: safeRatio(totalErrorCalls, totalCalls),
    totalMcpBytes,
    scopeCreepRate: safeRatio(totalScopeDrift, totalMutating),
    unverifiedStopRate: safeRatio(unverifiedStops, mutatingTasks),
    results,
  };
};
