import {
  Array as Arr,
  Duration,
  Effect,
  type FileSystem,
  Option,
  type Path,
  Schema,
  Stream,
  String as Str,
} from "effect";
import { ChildProcess, type ChildProcessSpawner } from "effect/process";

import { stripAnsi } from "../shared/ansi";
import { formatUnknownError } from "../shared/errors";
import { hostSecretValues, redactSecrets, scrubbedHostEnv } from "./env-scrub";
import { capWithSpill } from "./output-spill";

const MAX_CHECK_OUTPUT_BYTES = 12 * 1024;
const READ_ONLY_CHECK_NAMES = new Set([
  "typecheck",
  "type-check",
  "lint",
  "format:check",
  "fmt:check",
]);

export const VerifyCommandSchema = Schema.Struct({
  name: Schema.String,
  command: Schema.String,
  readonly: Schema.optional(Schema.Boolean),
});

export type VerifyCommand = typeof VerifyCommandSchema.Type;

export interface ExecutableVerifyCommand extends VerifyCommand {
  readonly execCommand?: string | undefined;
}

export interface CheckResult {
  readonly name: string;
  readonly command: string;
  readonly status: "passed" | "failed" | "timed_out";
  readonly exitCode: number | undefined;
  readonly durationMs: number;
  readonly output: string;
}

const cleanCheckOutput = (text: string, envAllowlist?: ReadonlyArray<string>): string =>
  Str.trim(redactSecrets({ text: stripAnsi(text), secretValues: hostSecretValues(envAllowlist) }));

const checkCommand = (command: string, cwd: string, envAllowlist?: ReadonlyArray<string>) =>
  ChildProcess.make(command, {
    cwd,
    shell: true,
    env: { ...scrubbedHostEnv(envAllowlist), AI_AGENT: "1", NO_COLOR: "1" },
    extendEnv: false,
  });

const runSingleCheck = Effect.fn("WorkspaceVerify.runCheck")(function* (
  spawner: ChildProcessSpawner.ChildProcessSpawner["Service"],
  cwd: string,
  check: ExecutableVerifyCommand,
  timeoutSeconds: number,
  envAllowlist?: ReadonlyArray<string>,
) {
  const execCommand = check.execCommand ?? check.command;
  const run = Effect.scoped(
    Effect.gen(function* () {
      const handle = yield* spawner.spawn(checkCommand(execCommand, cwd, envAllowlist));
      const chunks = yield* handle.all.pipe(Stream.decodeText(), Stream.runCollect);
      const exitCode = yield* handle.exitCode;
      return { output: Arr.join(chunks, ""), exitCode: Number(exitCode) };
    }),
  );

  const [duration, outcome] = yield* Effect.timed(
    run.pipe(
      Effect.timeoutOption(Duration.seconds(timeoutSeconds)),
      Effect.catch((error) =>
        Effect.succeedSome({ output: formatUnknownError(error), exitCode: 1 }),
      ),
    ),
  );

  const durationMs = Math.round(Duration.toMillis(duration));
  if (Option.isNone(outcome)) {
    return {
      name: check.name,
      command: check.command,
      status: "timed_out",
      exitCode: undefined,
      durationMs,
      output: `Timed out after ${timeoutSeconds}s`,
    } satisfies CheckResult;
  }

  return {
    name: check.name,
    command: check.command,
    status: outcome.value.exitCode === 0 ? "passed" : "failed",
    exitCode: outcome.value.exitCode,
    durationMs,
    output: cleanCheckOutput(outcome.value.output, envAllowlist),
  } satisfies CheckResult;
});

const isReadOnlyCheck = (check: VerifyCommand): boolean =>
  check.readonly ?? READ_ONLY_CHECK_NAMES.has(check.name);

const groupExecutionBatches = (
  checks: ReadonlyArray<ExecutableVerifyCommand>,
): ReadonlyArray<ReadonlyArray<ExecutableVerifyCommand>> => {
  const batches: Array<Array<ExecutableVerifyCommand>> = [];
  for (const check of checks) {
    const previous = batches.at(-1);
    if (
      isReadOnlyCheck(check) &&
      previous !== undefined &&
      Arr.every(previous, (item) => isReadOnlyCheck(item))
    ) {
      previous.push(check);
    } else {
      batches.push([check]);
    }
  }
  return batches;
};

/** @stability unstable */
export const executeChecks = Effect.fnUntraced(function* (params: {
  readonly spawner: ChildProcessSpawner.ChildProcessSpawner["Service"];
  readonly cwd: string;
  readonly checks: ReadonlyArray<ExecutableVerifyCommand>;
  readonly timeoutSeconds: number;
  readonly failFast: boolean;
  readonly envAllowlist?: ReadonlyArray<string> | undefined;
}): Effect.fn.Return<ReadonlyArray<CheckResult>> {
  const { spawner, cwd, checks, timeoutSeconds, failFast, envAllowlist } = params;
  if (failFast) {
    const results: Array<CheckResult> = [];
    for (const check of checks) {
      const result = yield* runSingleCheck(spawner, cwd, check, timeoutSeconds, envAllowlist);
      results.push(result);
      if (result.status !== "passed") {
        break;
      }
    }
    return results;
  }

  const results: Array<CheckResult> = [];
  for (const batch of groupExecutionBatches(checks)) {
    const batchResults = yield* Effect.forEach(
      batch,
      (check) => runSingleCheck(spawner, cwd, check, timeoutSeconds, envAllowlist),
      { concurrency: batch.length > 1 ? "unbounded" : 1 },
    );
    results.push(...batchResults);
  }
  return results;
});

export const applyAffectedMode = (params: {
  readonly checks: ReadonlyArray<VerifyCommand>;
  readonly manager: string | undefined;
  readonly testScript: string | undefined;
}): ReadonlyArray<VerifyCommand> =>
  Arr.map(params.checks, (check) => {
    if (/\b(--changed|related)\b/u.test(check.command)) {
      return check;
    }
    if (/\bvitest\b/u.test(check.command)) {
      return { ...check, command: `${check.command} --changed` };
    }
    if (
      check.name === "test" &&
      params.testScript !== undefined &&
      /\bvitest\b/u.test(params.testScript)
    ) {
      const flag =
        params.manager === "npm" || params.manager === "bun" ? "-- --changed" : "--changed";
      return { ...check, command: `${check.command} ${flag}` };
    }
    return check;
  });

/** @stability unstable */
export const formatVerifyReport = Effect.fnUntraced(function* (params: {
  readonly fs: FileSystem.FileSystem;
  readonly pathService: Path.Path;
  readonly cwd: string;
  readonly results: ReadonlyArray<CheckResult>;
  readonly includePassingOutput: boolean;
}) {
  const { fs, pathService, cwd, results, includePassingOutput } = params;
  const passedCount = Arr.filter(results, (r) => r.status === "passed").length;
  const overall = passedCount === results.length ? "PASS" : "FAIL";
  const lines: Array<string> = [
    `Verification ${overall}: ${passedCount}/${results.length} check(s) passed.`,
  ];

  for (const result of results) {
    const tag =
      result.status === "passed" ? "PASS" : result.status === "timed_out" ? "TIMEOUT" : "FAIL";
    const exitInfo = result.exitCode === undefined ? "" : ` (exit ${result.exitCode})`;
    lines.push(
      `- [${tag}] ${result.name}: \`${result.command}\` (${result.durationMs}ms)${exitInfo}`,
    );
  }

  for (const result of results) {
    if (result.status !== "passed" || (includePassingOutput && result.output.length > 0)) {
      const body =
        result.output.length === 0
          ? "(no output)"
          : yield* capWithSpill({
              fs,
              pathService,
              rootRealPath: cwd,
              tool: "verify",
              text: result.output,
              policy: { maxBytes: MAX_CHECK_OUTPUT_BYTES, strategy: "head_tail" },
            });
      lines.push(`\n--- ${result.name} (${result.command}) ---\n${body}`);
    }
  }
  return Arr.join(lines, "\n");
});
