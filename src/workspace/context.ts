import {
  Array as Arr,
  Duration,
  Effect,
  FileSystem,
  Option,
  Order,
  Record as Rec,
  Schema,
  String as Str,
} from "effect";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

import type { WorkspaceGuard } from "./confinement";
import { discoverWorkspaceSkills, type SkillSummary } from "./skills";

export type { SkillSummary };

const MAX_CONTEXT_FILE_CHARS = 4000;
const MAX_TOP_LEVEL_ENTRIES = 40;
const GIT_TIMEOUT = Duration.seconds(3);

const PackageJsonSchema = Schema.Struct({
  name: Schema.optional(Schema.String),
  packageManager: Schema.optional(Schema.String),
  scripts: Schema.optional(Schema.Record(Schema.String, Schema.String)),
});

const PackageJsonFromString = Schema.fromJsonString(PackageJsonSchema);

interface PackageSummary {
  readonly name: string | undefined;
  readonly packageManager: string;
  readonly scripts: ReadonlyArray<string>;
}

export interface GitSummary {
  readonly branch: string;
  readonly dirtyFiles: number;
}

interface ContextFileSummary {
  readonly relativePath: string;
  readonly content: string;
  readonly truncated: boolean;
}

interface WorkspaceSnapshot {
  readonly topLevelEntries: ReadonlyArray<string>;
  readonly git: Option.Option<GitSummary>;
  readonly pkg: Option.Option<PackageSummary>;
  readonly contextFiles: ReadonlyArray<ContextFileSummary>;
  readonly skills: ReadonlyArray<SkillSummary>;
}

const readOptionalContainedText = (
  fs: FileSystem.FileSystem,
  guard: WorkspaceGuard["Service"],
  relativePath: string,
): Effect.Effect<Option.Option<string>> =>
  guard.resolveContainedPath(relativePath).pipe(
    Effect.flatMap((safePath) => fs.readFileString(safePath, "utf8")),
    Effect.asSome,
    Effect.orElseSucceed(() => Option.none<string>()),
  );

const existsContained = (
  guard: WorkspaceGuard["Service"],
  relativePath: string,
): Effect.Effect<boolean> =>
  guard.resolveContainedPath(relativePath).pipe(
    Effect.as(true),
    Effect.orElseSucceed(() => false),
  );

const detectPackageManager = Effect.fnUntraced(function* (params: {
  readonly guard: WorkspaceGuard["Service"];
  readonly declaredPackageManager: string | undefined;
}) {
  const { guard, declaredPackageManager } = params;
  const declared =
    declaredPackageManager === undefined ? undefined : Str.split("@")(declaredPackageManager)[0];
  if (declared !== undefined && declared.length > 0) {
    return declared;
  }
  const lockfiles = [
    ["pnpm-lock.yaml", "pnpm"],
    ["yarn.lock", "yarn"],
    ["bun.lock", "bun"],
    ["bun.lockb", "bun"],
  ] as const;
  for (const [file, manager] of lockfiles) {
    if (yield* existsContained(guard, file)) {
      return manager;
    }
  }
  return "npm";
});

const readPackageSummary = Effect.fnUntraced(function* (
  fs: FileSystem.FileSystem,
  guard: WorkspaceGuard["Service"],
) {
  const rawOption = yield* readOptionalContainedText(fs, guard, "package.json");
  if (Option.isNone(rawOption)) {
    return Option.none<PackageSummary>();
  }

  const parsedOption = yield* Schema.decodeEffect(PackageJsonFromString)(rawOption.value).pipe(
    Effect.asSome,
    Effect.orElseSucceed(() => Option.none<typeof PackageJsonSchema.Type>()),
  );
  if (Option.isNone(parsedOption)) {
    return Option.none<PackageSummary>();
  }

  const parsed = parsedOption.value;
  const packageManager = yield* detectPackageManager({
    guard,
    declaredPackageManager: parsed.packageManager,
  });
  const scripts =
    parsed.scripts === undefined ? [] : Arr.sort(Rec.keys(parsed.scripts), Order.String);

  return Option.some<PackageSummary>({ name: parsed.name, packageManager, scripts });
});

const readTopLevelEntries = Effect.fnUntraced(function* (
  fs: FileSystem.FileSystem,
  guard: WorkspaceGuard["Service"],
) {
  const entries = yield* fs
    .readDirectoryEntries(guard.rootRealPath)
    .pipe(Effect.orElseSucceed((): ReadonlyArray<FileSystem.DirectoryEntry> => []));

  const visible = Arr.filter(
    entries,
    (entry) => entry.name !== ".git" && entry.name !== "node_modules",
  );
  const labels = Arr.map(visible, (entry) =>
    entry.type === "Directory" ? `${entry.name}/` : entry.name,
  );
  return Arr.take(Arr.sort(labels, Order.String), MAX_TOP_LEVEL_ENTRIES);
});

const readContextFiles = Effect.fnUntraced(function* (
  fs: FileSystem.FileSystem,
  guard: WorkspaceGuard["Service"],
) {
  const candidates = ["AGENTS.md", "CLAUDE.md"] as const;
  const results: Array<ContextFileSummary> = [];
  for (const candidate of candidates) {
    const textOption = yield* readOptionalContainedText(fs, guard, candidate);
    if (Option.isNone(textOption)) {
      continue;
    }
    const trimmed = Str.trim(textOption.value);
    if (trimmed.length === 0) {
      continue;
    }
    const truncated = trimmed.length > MAX_CONTEXT_FILE_CHARS;
    results.push({
      relativePath: candidate,
      content: truncated
        ? `${Str.slice(0, MAX_CONTEXT_FILE_CHARS)(trimmed)}\n...[truncated]`
        : trimmed,
      truncated,
    });
  }
  return results;
});

const runGitQuery = (
  spawner: ChildProcessSpawner.ChildProcessSpawner["Service"],
  cwd: string,
  args: ReadonlyArray<string>,
): Effect.Effect<Option.Option<string>> =>
  spawner.string(ChildProcess.make("git", args, { cwd })).pipe(
    Effect.timeoutOption(GIT_TIMEOUT),
    Effect.map(Option.map((value) => Str.trim(value))),
    Effect.orElseSucceed(() => Option.none<string>()),
  );

/** @stability unstable */
export const readGitSummary = Effect.fnUntraced(function* (guard: WorkspaceGuard["Service"]) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const branchOption = yield* runGitQuery(spawner, guard.rootRealPath, [
    "rev-parse",
    "--abbrev-ref",
    "HEAD",
  ]);
  if (Option.isNone(branchOption) || branchOption.value.length === 0) {
    return Option.none<GitSummary>();
  }

  const statusOption = yield* runGitQuery(spawner, guard.rootRealPath, [
    "status",
    "--porcelain",
    "--untracked-files=normal",
  ]);
  const statusText = Option.getOrElse(statusOption, () => "");
  const dirtyFiles =
    statusText.length === 0
      ? 0
      : Arr.filter(Str.split("\n")(statusText), (line) => Str.trim(line).length > 0).length;

  return Option.some<GitSummary>({ branch: branchOption.value, dirtyFiles });
});

/** @stability unstable */
export const collectWorkspaceSnapshot = Effect.fn("WorkspaceContext.collect")(function* (
  guard: WorkspaceGuard["Service"],
) {
  const fs = yield* FileSystem.FileSystem;
  const [topLevelEntries, git, pkg, contextFiles, skills] = yield* Effect.all(
    [
      readTopLevelEntries(fs, guard),
      readGitSummary(guard),
      readPackageSummary(fs, guard),
      readContextFiles(fs, guard),
      discoverWorkspaceSkills(guard),
    ],
    { concurrency: "unbounded" },
  );

  return { topLevelEntries, git, pkg, contextFiles, skills } satisfies WorkspaceSnapshot;
});

export const formatWorkspaceInstructions = (params: {
  readonly cwd: string;
  readonly readOnly: boolean;
  readonly snapshot: WorkspaceSnapshot;
}): string => {
  const { cwd, readOnly, snapshot } = params;
  const modeNote = readOnly
    ? "Running in READ-ONLY mode: batch and read are available."
    : "Running in READ-WRITE mode: batch, read, write, edit, and bash are available.";
  const sections: Array<string> = [
    `Local coding agent harness scoped to workspace: ${cwd}.`,
    modeNote,
    "All file tools are confined to the workspace root. Use batch to run multiple tool calls in one round-trip, and bash for search, git, and project commands.",
  ];
  if (Option.isSome(snapshot.git)) {
    const { branch, dirtyFiles } = snapshot.git.value;
    const status = dirtyFiles === 0 ? "clean working tree" : `${dirtyFiles} uncommitted change(s)`;
    sections.push(`Git: branch '${branch}' (${status}).`);
  }
  if (Option.isSome(snapshot.pkg)) {
    const pkg = snapshot.pkg.value;
    const scriptList = pkg.scripts.length > 0 ? Arr.join(pkg.scripts, ", ") : "(none)";
    sections.push(
      `Project: ${pkg.name ?? "package.json"} | packageManager: ${pkg.packageManager} | scripts: ${scriptList}`,
    );
  }
  if (snapshot.topLevelEntries.length > 0) {
    sections.push(`Top-level entries: ${Arr.join(snapshot.topLevelEntries, ", ")}`);
  }

  if (snapshot.skills.length > 0) {
    const skillLines = Arr.map(
      snapshot.skills,
      (skill) => `- ${skill.name}: ${skill.description} (use read on '${skill.relativePath}')`,
    );
    sections.push(`Available workspace skills:\n${Arr.join(skillLines, "\n")}`);
  }

  for (const file of snapshot.contextFiles) {
    sections.push(`Workspace guidance (${file.relativePath}):\n${file.content}`);
  }

  return Arr.join(sections, "\n\n");
};
