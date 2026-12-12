import * as fs from "node:fs/promises";

import { Duration, Effect, Option, Schema, Stream } from "effect";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

import type { WorkspaceGuard } from "./confinement";

const DEFAULT_TIMEOUT_SECONDS = 120;
const MAX_OUTPUT_CHARS_PER_CHECK = 8000;

export class VerifyError extends Schema.TaggedError<VerifyError>()("VerifyError", {
  message: Schema.String,
}) {}

export const VerifyCommandSchema = Schema.Struct({
  name: Schema.String,
  command: Schema.String,
});

export type VerifyCommand = typeof VerifyCommandSchema.Type;

const HarnessConfigSchema = Schema.Struct({
  verify: Schema.optional(
    Schema.Struct({
      checks: Schema.optional(Schema.Array(VerifyCommandSchema)),
      timeoutSeconds: Schema.optional(Schema.Number),
    }),
  ),
});

const PackageJsonScriptsSchema = Schema.Struct({
  packageManager: Schema.optional(Schema.String),
  scripts: Schema.optional(Schema.Record(Schema.String, Schema.String)),
});

export interface VerifyOptions {
  readonly checks?: ReadonlyArray<string> | undefined;
  readonly commands?: ReadonlyArray<VerifyCommand> | undefined;
  readonly failFast?: boolean | undefined;
  readonly timeoutSeconds?: number | undefined;
  readonly includePassingOutput?: boolean | undefined;
}

interface CheckResult {
  readonly name: string;
  readonly command: string;
  readonly status: "passed" | "failed" | "timed_out";
  readonly exitCode: number | undefined;
  readonly durationMs: number;
  readonly output: string;
}

const existsContained = (
  guard: WorkspaceGuard["Service"],
  relativePath: string,
): Effect.Effect<boolean> =>
  guard.resolveContainedPath(relativePath).pipe(
    Effect.as(true),
    Effect.catch(() => Effect.succeed(false)),
  );

const readContainedJson = <A>(
  guard: WorkspaceGuard["Service"],
  relativePath: string,
  schema: Schema.Decoder<A, never>,
): Effect.Effect<Option.Option<A>> =>
  guard.resolveContainedPath(relativePath).pipe(
    Effect.flatMap((safePath) => Effect.tryPromise(() => fs.readFile(safePath, "utf8"))),
    Effect.flatMap((raw) => Effect.try(() => JSON.parse(raw) as unknown)),
    Effect.flatMap(Schema.decodeUnknownEffect(schema)),
    Effect.map(Option.some),
    Effect.catch(() => Effect.succeed(Option.none())),
  );

const detectPackageManager = Effect.fnUntraced(function* (
  guard: WorkspaceGuard["Service"],
  declared: string | undefined,
) {
  const manager = declared?.split("@")[0];
  if (manager !== undefined && manager.length > 0) {
    return manager;
  }
  const lockfiles = [
    ["pnpm-lock.yaml", "pnpm"],
    ["yarn.lock", "yarn"],
    ["bun.lock", "bun"],
    ["bun.lockb", "bun"],
  ] as const;
  for (const [file, name] of lockfiles) {
    if (yield* existsContained(guard, file)) {
      return name;
    }
  }
  return "npm";
});

const formatScriptCommand = (manager: string, script: string): string =>
  manager === "npm" ? `npm run ${script}` : `${manager} ${script}`;

const detectPackageChecks = (
  manager: string,
  scripts: Readonly<Record<string, string>>,
): ReadonlyArray<VerifyCommand> => {
  const preferredGroups = [
    ["typecheck", "type-check"],
    ["lint"],
    ["format:check", "fmt:check"],
    ["test"],
  ] as const;

  const detected: Array<VerifyCommand> = [];
  for (const group of preferredGroups) {
    const found = group.find((name) => scripts[name] !== undefined);
    if (found !== undefined) {
      detected.push({ name: found, command: formatScriptCommand(manager, found) });
    }
  }

  if (detected.length === 0) {
    for (const fallback of ["check", "build"] as const) {
      if (scripts[fallback] !== undefined) {
        detected.push({ name: fallback, command: formatScriptCommand(manager, fallback) });
      }
    }
  }
  return detected;
};

const detectDefaultChecks = Effect.fnUntraced(function* (guard: WorkspaceGuard["Service"]) {
  const harnessConfig = yield* readContainedJson(
    guard,
    ".harness/config.json",
    HarnessConfigSchema,
  );
  if (
    Option.isSome(harnessConfig) &&
    harnessConfig.value.verify?.checks !== undefined &&
    harnessConfig.value.verify.checks.length > 0
  ) {
    return {
      checks: harnessConfig.value.verify.checks,
      defaultTimeoutSeconds: harnessConfig.value.verify.timeoutSeconds,
    };
  }

  const pkg = yield* readContainedJson(guard, "package.json", PackageJsonScriptsSchema);
  if (Option.isNone(pkg) || pkg.value.scripts === undefined) {
    return { checks: [] as ReadonlyArray<VerifyCommand>, defaultTimeoutSeconds: undefined };
  }

  const manager = yield* detectPackageManager(guard, pkg.value.packageManager);
  return {
    checks: detectPackageChecks(manager, pkg.value.scripts),
    defaultTimeoutSeconds: undefined,
  };
});

const trimTail = (text: string, maxChars: number): string => {
  const trimmed = text.trim();
  if (trimmed.length <= maxChars) {
    return trimmed;
  }
  return `...[truncated ${trimmed.length - maxChars} chars]\n${trimmed.slice(trimmed.length - maxChars)}`;
};

const runSingleCheck = Effect.fn("WorkspaceVerify.runCheck")(function* (
  spawner: ChildProcessSpawner.ChildProcessSpawner["Service"],
  cwd: string,
  check: VerifyCommand,
  timeoutSeconds: number,
) {
  const startedAt = performance.now();

  const run = Effect.scoped(
    Effect.gen(function* () {
      const handle = yield* spawner.spawn(ChildProcess.make(check.command, { cwd, shell: true }));
      const chunks = yield* handle.all.pipe(Stream.decodeText(), Stream.runCollect);
      const exitCode = yield* handle.exitCode;
      return { output: chunks.join(""), exitCode: Number(exitCode) };
    }),
  );

  const outcome = yield* run.pipe(
    Effect.timeoutOption(Duration.seconds(timeoutSeconds)),
    Effect.catch((error) =>
      Effect.succeed(
        Option.some({
          output: error instanceof Error ? error.message : String(error),
          exitCode: 1,
        }),
      ),
    ),
  );

  const durationMs = Math.round(performance.now() - startedAt);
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
    output: trimTail(outcome.value.output, MAX_OUTPUT_CHARS_PER_CHECK),
  } satisfies CheckResult;
});

const selectChecks = (
  detectedChecks: ReadonlyArray<VerifyCommand>,
  options: VerifyOptions,
): Effect.Effect<ReadonlyArray<VerifyCommand>, VerifyError> => {
  if (options.commands !== undefined && options.commands.length > 0) {
    return Effect.succeed(options.commands);
  }
  if (options.checks !== undefined && options.checks.length > 0) {
    const requested = new Set(options.checks);
    const missing = options.checks.filter(
      (name) => !detectedChecks.some((check) => check.name === name),
    );
    if (missing.length > 0) {
      const available = detectedChecks.map((check) => check.name).join(", ") || "(none)";
      return Effect.fail(
        new VerifyError({
          message: `Unknown check(s): ${missing.join(", ")}. Available checks: ${available}`,
        }),
      );
    }
    return Effect.succeed(detectedChecks.filter((check) => requested.has(check.name)));
  }
  if (detectedChecks.length === 0) {
    return Effect.fail(
      new VerifyError({
        message:
          "No verification checks found. Add scripts to package.json, define .harness/config.json, or pass explicit commands.",
      }),
    );
  }
  return Effect.succeed(detectedChecks);
};

const formatVerifyReport = (
  results: ReadonlyArray<CheckResult>,
  includePassingOutput: boolean,
): string => {
  const passedCount = results.filter((r) => r.status === "passed").length;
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
      lines.push(`\n--- ${result.name} (${result.command}) ---\n${result.output || "(no output)"}`);
    }
  }
  return lines.join("\n");
};

export const runWorkspaceVerification = Effect.fn("WorkspaceVerify.run")(function* (
  guard: WorkspaceGuard["Service"],
  options: VerifyOptions,
) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const { checks: detectedChecks, defaultTimeoutSeconds } = yield* detectDefaultChecks(guard);
  const selectedChecks = yield* selectChecks(detectedChecks, options);
  const timeoutSeconds = Math.max(
    1,
    Math.floor(options.timeoutSeconds ?? defaultTimeoutSeconds ?? DEFAULT_TIMEOUT_SECONDS),
  );
  const failFast = options.failFast ?? false;

  const results: Array<CheckResult> = [];
  for (const check of selectedChecks) {
    const result = yield* runSingleCheck(spawner, guard.rootRealPath, check, timeoutSeconds);
    results.push(result);
    if (failFast && result.status !== "passed") {
      break;
    }
  }

  return formatVerifyReport(results, options.includePassingOutput ?? false);
});
