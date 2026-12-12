import { Array as Arr, Effect, type FileSystem, Option, type Path, Schema } from "effect";
import type { ChildProcessSpawner } from "effect/process";

import { saveEvidenceArtifact } from "./artifacts";
import { HarnessConfigFromString } from "./config";
import type { WorkspaceGuard } from "./confinement";
import { detectPackageManager } from "./context";
import {
  applyAffectedMode,
  type ExecutableVerifyCommand,
  executeChecks,
  formatVerifyReport,
  type VerifyCommand,
  VerifyCommandSchema,
} from "./verify-runner";

export { VerifyCommandSchema, type VerifyCommand };

const DEFAULT_TIMEOUT_SECONDS = 120;

export class VerifyError extends Schema.TaggedError<VerifyError>()("VerifyError", {
  message: Schema.String,
}) {}

const PackageJsonScriptsSchema = Schema.Struct({
  packageManager: Schema.optional(Schema.String),
  scripts: Schema.optional(Schema.Record(Schema.String, Schema.String)),
});

const PackageJsonScriptsFromString = Schema.fromJsonString(PackageJsonScriptsSchema);

export interface VerifyOptions {
  readonly checks?: ReadonlyArray<string> | undefined;
  readonly commands?: ReadonlyArray<VerifyCommand> | undefined;
  readonly failFast?: boolean | undefined;
  readonly timeoutSeconds?: number | undefined;
  readonly includePassingOutput?: boolean | undefined;
  readonly affected?: boolean | undefined;
  readonly saveArtifact?: boolean | string | undefined;
  readonly prepareCommand?:
    | ((command: string) => Effect.Effect<string, { readonly message: string }>)
    | undefined;
}

const readContainedJson = <A>(
  fs: FileSystem.FileSystem,
  guard: WorkspaceGuard["Service"],
  relativePath: string,
  schema: Schema.Decoder<A, never>,
): Effect.Effect<Option.Option<A>> =>
  guard.resolveContainedPath(relativePath).pipe(
    Effect.flatMap((safePath) => fs.readFileString(safePath, "utf8")),
    Effect.flatMap(Schema.decodeUnknownEffect(schema)),
    Effect.asSome,
    Effect.orElseSucceed(() => Option.none<A>()),
  );

const formatScriptCommand = (manager: string, script: string): string =>
  manager === "npm" || manager === "bun" ? `${manager} run ${script}` : `${manager} ${script}`;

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
    const found = Arr.findFirst(group, (name) => scripts[name] !== undefined);
    if (Option.isSome(found)) {
      detected.push({ name: found.value, command: formatScriptCommand(manager, found.value) });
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

interface DetectedChecks {
  readonly checks: ReadonlyArray<VerifyCommand>;
  readonly defaultTimeoutSeconds: number | undefined;
  readonly manager: string | undefined;
  readonly testScript: string | undefined;
}

const detectDefaultChecks = Effect.fnUntraced(function* (
  fs: FileSystem.FileSystem,
  guard: WorkspaceGuard["Service"],
): Effect.fn.Return<DetectedChecks> {
  const harnessConfig = yield* readContainedJson(
    fs,
    guard,
    ".harness/config.json",
    HarnessConfigFromString,
  );
  const pkg = yield* readContainedJson(fs, guard, "package.json", PackageJsonScriptsFromString);
  const manager = Option.isSome(pkg)
    ? yield* detectPackageManager({
        guard,
        declaredPackageManager: pkg.value.packageManager,
      })
    : undefined;
  const testScript = Option.isSome(pkg) ? pkg.value.scripts?.["test"] : undefined;

  if (
    Option.isSome(harnessConfig) &&
    harnessConfig.value.verify?.checks !== undefined &&
    harnessConfig.value.verify.checks.length > 0
  ) {
    return {
      checks: harnessConfig.value.verify.checks,
      defaultTimeoutSeconds: harnessConfig.value.verify.timeoutSeconds,
      manager,
      testScript,
    };
  }

  if (Option.isNone(pkg) || pkg.value.scripts === undefined || manager === undefined) {
    return { checks: [], defaultTimeoutSeconds: undefined, manager, testScript };
  }

  return {
    checks: detectPackageChecks(manager, pkg.value.scripts),
    defaultTimeoutSeconds: undefined,
    manager,
    testScript,
  };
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
    const missing = Arr.filter(
      options.checks,
      (name) => !Arr.some(detectedChecks, (check) => check.name === name),
    );
    if (missing.length > 0) {
      const available = Arr.join(
        Arr.map(detectedChecks, (check) => check.name),
        ", ",
      );
      return Effect.fail(
        VerifyError.make({
          message: `Unknown check(s): ${Arr.join(missing, ", ")}. Available checks: ${available || "(none)"}`,
        }),
      );
    }
    return Effect.succeed(Arr.filter(detectedChecks, (check) => requested.has(check.name)));
  }
  if (detectedChecks.length === 0) {
    return Effect.fail(
      VerifyError.make({
        message:
          "No verification checks found. Add scripts to package.json, define .harness/config.json, or pass explicit commands.",
      }),
    );
  }
  return Effect.succeed(detectedChecks);
};

const maybeSaveVerifyArtifact = Effect.fnUntraced(function* (params: {
  readonly fs: FileSystem.FileSystem;
  readonly pathService: Path.Path;
  readonly guard: WorkspaceGuard["Service"];
  readonly report: string;
  readonly saveArtifact: boolean | string | undefined;
}): Effect.fn.Return<string, VerifyError> {
  if (params.saveArtifact === undefined || params.saveArtifact === false) {
    return params.report;
  }
  const artifactPath = yield* saveEvidenceArtifact({
    fs: params.fs,
    pathService: params.pathService,
    guard: params.guard,
    kind: "verify",
    extension: "md",
    content: `${params.report}\n`,
    name: typeof params.saveArtifact === "string" ? params.saveArtifact : undefined,
  }).pipe(Effect.mapError((error) => VerifyError.make({ message: error.message })));
  return `${params.report}\n\nArtifact saved: ${artifactPath}`;
});

const prepareVerificationChecks = Effect.fnUntraced(function* (
  checks: ReadonlyArray<VerifyCommand>,
  prepareCommand?: VerifyOptions["prepareCommand"],
): Effect.fn.Return<ReadonlyArray<ExecutableVerifyCommand>, VerifyError> {
  if (prepareCommand === undefined) {
    return checks;
  }
  return yield* Effect.forEach(
    checks,
    (check) =>
      prepareCommand(check.command).pipe(
        Effect.mapBoth({
          onSuccess: (execCommand): ExecutableVerifyCommand => ({ ...check, execCommand }),
          onFailure: (error) => VerifyError.make({ message: error.message }),
        }),
      ),
    { concurrency: 1 },
  );
});

/** @stability unstable */
export const runWorkspaceVerification = Effect.fn("WorkspaceVerify.run")(function* (params: {
  readonly fs: FileSystem.FileSystem;
  readonly pathService: Path.Path;
  readonly spawner: ChildProcessSpawner.ChildProcessSpawner["Service"];
  readonly guard: WorkspaceGuard["Service"];
  readonly options: VerifyOptions;
  readonly envAllowlist?: ReadonlyArray<string> | undefined;
}) {
  const { fs, pathService, spawner, guard, options, envAllowlist } = params;
  const detected = yield* detectDefaultChecks(fs, guard);
  const selected = yield* selectChecks(detected.checks, options);
  const resolvedChecks =
    options.affected === true
      ? applyAffectedMode({
          checks: selected,
          manager: detected.manager,
          testScript: detected.testScript,
        })
      : selected;
  const checks = yield* prepareVerificationChecks(resolvedChecks, options.prepareCommand);
  const timeoutSeconds = Math.max(
    1,
    Math.floor(options.timeoutSeconds ?? detected.defaultTimeoutSeconds ?? DEFAULT_TIMEOUT_SECONDS),
  );
  const results = yield* executeChecks({
    spawner,
    cwd: guard.rootRealPath,
    checks,
    timeoutSeconds,
    failFast: options.failFast ?? false,
    envAllowlist,
  });

  const report = yield* formatVerifyReport({
    fs,
    pathService,
    cwd: guard.rootRealPath,
    results,
    includePassingOutput: options.includePassingOutput ?? false,
  });
  return yield* maybeSaveVerifyArtifact({
    fs,
    pathService,
    guard,
    report,
    saveArtifact: options.saveArtifact,
  });
});
