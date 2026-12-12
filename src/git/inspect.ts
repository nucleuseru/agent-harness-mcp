import {
  Array as Arr,
  Duration,
  Effect,
  Number as Num,
  Option,
  type Path,
  Schema,
  Stream,
  String as Str,
} from "effect";
import { ChildProcess, type ChildProcessSpawner } from "effect/process";

import { formatUnknownError } from "../shared/errors";
import type { WorkspaceGuard } from "../workspace/confinement";
import { scrubbedHostEnv } from "../workspace/env-scrub";

const GIT_TIMEOUT = Duration.seconds(15);
const DEFAULT_LOG_LIMIT = 20;
const MAX_LOG_LIMIT = 100;

export class GitInspectError extends Schema.TaggedError<GitInspectError>()("GitInspectError", {
  message: Schema.String,
}) {}

export interface GitInspectInput {
  readonly action: "status" | "diff" | "log";
  readonly path?: string | undefined;
  readonly ref?: string | undefined;
  readonly staged?: boolean | undefined;
  readonly stat?: boolean | undefined;
  readonly limit?: number | undefined;
}

const validateRef = (
  ref: string | undefined,
): Effect.Effect<string | undefined, GitInspectError> => {
  if (ref === undefined || Str.trim(ref).length === 0) {
    return Effect.undefined;
  }
  const trimmed = Str.trim(ref);
  if (Str.startsWith("-")(trimmed) || /\s/u.test(trimmed)) {
    return Effect.fail(
      GitInspectError.make({
        message: `Invalid git ref '${ref}': must not start with '-' or contain whitespace`,
      }),
    );
  }
  return Effect.succeed(trimmed);
};

const resolveRelativeGitPath = Effect.fnUntraced(function* (
  pathService: Path.Path,
  guard: WorkspaceGuard["Service"],
  targetPath: string | undefined,
): Effect.fn.Return<string | undefined, GitInspectError> {
  if (targetPath === undefined || Str.trim(targetPath).length === 0) {
    return undefined;
  }
  const safe = yield* guard
    .resolveContainedPath(targetPath, { allowMissingLeaf: true })
    .pipe(Effect.mapError((error) => GitInspectError.make({ message: error.message })));
  const rel = pathService.relative(guard.rootRealPath, safe);
  return rel.length === 0 ? "." : Str.replaceAll("\\", "/")(rel);
});

const execGit = Effect.fn("GitInspect.exec")(function* (params: {
  readonly spawner: ChildProcessSpawner.ChildProcessSpawner["Service"];
  readonly cwd: string;
  readonly args: ReadonlyArray<string>;
}): Effect.fn.Return<{ readonly output: string; readonly exitCode: number }, GitInspectError> {
  const { spawner, cwd, args } = params;
  const run = Effect.scoped(
    Effect.gen(function* () {
      const handle = yield* spawner.spawn(
        ChildProcess.make("git", args, {
          cwd,
          env: { ...scrubbedHostEnv(), GIT_TERMINAL_PROMPT: "0", NO_COLOR: "1" },
          extendEnv: false,
        }),
      );
      const chunks = yield* handle.all.pipe(Stream.decodeText(), Stream.runCollect);
      const exitCode = yield* handle.exitCode;
      return { output: Arr.join(chunks, ""), exitCode: Number(exitCode) };
    }),
  );

  const outcome = yield* run.pipe(
    Effect.timeoutOption(GIT_TIMEOUT),
    Effect.mapError((error) => GitInspectError.make({ message: formatUnknownError(error) })),
  );
  if (Option.isNone(outcome)) {
    return yield* GitInspectError.make({ message: "git command timed out" });
  }
  return outcome.value;
});

const buildGitArgs = (params: {
  readonly input: GitInspectInput;
  readonly ref: string | undefined;
  readonly relPath: string | undefined;
}): ReadonlyArray<string> => {
  const { input, ref, relPath } = params;
  const tail = relPath === undefined ? [] : ["--", relPath];
  if (input.action === "status") {
    return ["status", "--short", "--branch", ...tail];
  }
  if (input.action === "diff") {
    const args: Array<string> = ["diff", "--no-color"];
    if (input.staged === true) {
      args.push("--cached");
    }
    if (input.stat === true) {
      args.push("--stat");
    }
    if (ref !== undefined) {
      args.push(ref);
    }
    return [...args, ...tail];
  }
  const rawLimit =
    input.limit !== undefined && Number.isFinite(input.limit) ? input.limit : DEFAULT_LOG_LIMIT;
  const limit = Num.clamp(Math.floor(rawLimit), { minimum: 1, maximum: MAX_LOG_LIMIT });
  const logArgs: Array<string> = ["log", "--no-color", "--oneline", "--decorate", "-n", `${limit}`];
  if (ref !== undefined) {
    logArgs.push(ref);
  }
  return [...logArgs, ...tail];
};

/** @stability unstable */
export const runGitInspect = Effect.fn("GitInspect.run")(function* (params: {
  readonly spawner: ChildProcessSpawner.ChildProcessSpawner["Service"];
  readonly pathService: Path.Path;
  readonly guard: WorkspaceGuard["Service"];
  readonly input: GitInspectInput;
}): Effect.fn.Return<string, GitInspectError> {
  const { spawner, pathService, guard, input } = params;
  const ref = yield* validateRef(input.ref);
  const relPath = yield* resolveRelativeGitPath(pathService, guard, input.path);
  const args = buildGitArgs({ input, ref, relPath });
  const result = yield* execGit({ spawner, cwd: guard.rootRealPath, args });
  if (result.exitCode !== 0) {
    const detail = Str.trim(result.output);
    return yield* GitInspectError.make({
      message:
        detail.length > 0 ? detail : `git ${input.action} failed with exit ${result.exitCode}`,
    });
  }
  const trimmed = Str.trimEnd(result.output);
  if (trimmed.length === 0) {
    return input.action === "diff" ? "(no diff)" : "(no output)";
  }
  return trimmed;
});
