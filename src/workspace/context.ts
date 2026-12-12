import * as fs from "node:fs/promises";

import { Duration, Effect, Option, Schema } from "effect";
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

export interface PackageSummary {
  readonly name: string | undefined;
  readonly packageManager: string;
  readonly scripts: ReadonlyArray<string>;
}

export interface GitSummary {
  readonly branch: string;
  readonly dirtyFiles: number;
}

export interface ContextFileSummary {
  readonly relativePath: string;
  readonly content: string;
  readonly truncated: boolean;
}

export interface WorkspaceSnapshot {
  readonly topLevelEntries: ReadonlyArray<string>;
  readonly git: Option.Option<GitSummary>;
  readonly pkg: Option.Option<PackageSummary>;
  readonly contextFiles: ReadonlyArray<ContextFileSummary>;
  readonly skills: ReadonlyArray<SkillSummary>;
}

const readOptionalContainedText = (
  guard: WorkspaceGuard["Service"],
  relativePath: string,
): Effect.Effect<Option.Option<string>> =>
  guard.resolveContainedPath(relativePath).pipe(
    Effect.flatMap((safePath) => Effect.tryPromise(() => fs.readFile(safePath, "utf8"))),
    Effect.map(Option.some),
    Effect.catch(() => Effect.succeed(Option.none())),
  );

const existsContained = (
  guard: WorkspaceGuard["Service"],
  relativePath: string,
): Effect.Effect<boolean> =>
  guard.resolveContainedPath(relativePath).pipe(
    Effect.as(true),
    Effect.catch(() => Effect.succeed(false)),
  );

const detectPackageManager = Effect.fnUntraced(function* (
  guard: WorkspaceGuard["Service"],
  declaredPackageManager: string | undefined,
) {
  const declared = declaredPackageManager?.split("@")[0];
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

const readPackageSummary = Effect.fnUntraced(function* (guard: WorkspaceGuard["Service"]) {
  const rawOption = yield* readOptionalContainedText(guard, "package.json");
  if (Option.isNone(rawOption)) {
    return Option.none<PackageSummary>();
  }

  const parsedOption = yield* Effect.try(() => JSON.parse(rawOption.value) as unknown).pipe(
    Effect.flatMap(Schema.decodeUnknownEffect(PackageJsonSchema)),
    Effect.map(Option.some),
    Effect.catch(() => Effect.succeed(Option.none())),
  );
  if (Option.isNone(parsedOption)) {
    return Option.none<PackageSummary>();
  }

  const parsed = parsedOption.value;
  const packageManager = yield* detectPackageManager(guard, parsed.packageManager);
  const scripts = parsed.scripts === undefined ? [] : Object.keys(parsed.scripts).toSorted();

  return Option.some<PackageSummary>({ name: parsed.name, packageManager, scripts });
});

const readTopLevelEntries = Effect.fnUntraced(function* (guard: WorkspaceGuard["Service"]) {
  const entries = yield* Effect.tryPromise(() =>
    fs.readdir(guard.rootRealPath, { withFileTypes: true }),
  ).pipe(Effect.catch(() => Effect.succeed([])));

  return entries
    .filter((entry) => entry.name !== ".git" && entry.name !== "node_modules")
    .map((entry) => (entry.isDirectory() ? `${entry.name}/` : entry.name))
    .toSorted()
    .slice(0, MAX_TOP_LEVEL_ENTRIES);
});

const readContextFiles = Effect.fnUntraced(function* (guard: WorkspaceGuard["Service"]) {
  const results: Array<ContextFileSummary> = [];
  for (const candidate of ["AGENTS.md", "CLAUDE.md"] as const) {
    const textOption = yield* readOptionalContainedText(guard, candidate);
    if (Option.isNone(textOption)) {
      continue;
    }
    const trimmed = textOption.value.trim();
    if (trimmed.length === 0) {
      continue;
    }
    const truncated = trimmed.length > MAX_CONTEXT_FILE_CHARS;
    results.push({
      relativePath: candidate,
      content: truncated ? `${trimmed.slice(0, MAX_CONTEXT_FILE_CHARS)}\n...[truncated]` : trimmed,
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
    Effect.map(Option.map((value) => value.trim())),
    Effect.catch(() => Effect.succeed(Option.none())),
  );

const readGitSummary = Effect.fnUntraced(function* (guard: WorkspaceGuard["Service"]) {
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
      : statusText.split("\n").filter((line) => line.trim().length > 0).length;

  return Option.some<GitSummary>({ branch: branchOption.value, dirtyFiles });
});

export const collectWorkspaceSnapshot = Effect.fn("WorkspaceContext.collect")(function* (
  guard: WorkspaceGuard["Service"],
) {
  const [topLevelEntries, git, pkg, contextFiles, skills] = yield* Effect.all(
    [
      readTopLevelEntries(guard),
      readGitSummary(guard),
      readPackageSummary(guard),
      readContextFiles(guard),
      discoverWorkspaceSkills(guard),
    ],
    { concurrency: "unbounded" },
  );

  return { topLevelEntries, git, pkg, contextFiles, skills } satisfies WorkspaceSnapshot;
});

export const formatWorkspaceInstructions = (
  options: { readonly cwd: string; readonly readOnly: boolean },
  snapshot: WorkspaceSnapshot,
): string => {
  const modeNote = options.readOnly
    ? "Running in READ-ONLY mode: read, read_many, grep, find, and ls are available."
    : "Running in READ-WRITE mode: read, read_many, grep, find, ls, write, edit, multi_edit, move_file, delete_file, verify, and bash are available.";

  const sections: Array<string> = [
    `Local coding agent harness scoped to workspace: ${options.cwd}.`,
    modeNote,
    "All file tools are confined to the workspace root. Use read_many to batch reads, multi_edit for coordinated multi-file edits, and verify to run project checks in one call.",
  ];

  if (Option.isSome(snapshot.git)) {
    const { branch, dirtyFiles } = snapshot.git.value;
    const cleanliness =
      dirtyFiles === 0 ? "clean working tree" : `${dirtyFiles} uncommitted change(s)`;
    sections.push(`Git: branch '${branch}' (${cleanliness}).`);
  }

  if (Option.isSome(snapshot.pkg)) {
    const pkg = snapshot.pkg.value;
    const pkgLabel = pkg.name ?? "package.json";
    const scriptList = pkg.scripts.length > 0 ? pkg.scripts.join(", ") : "(none)";
    sections.push(
      `Project: ${pkgLabel} | packageManager: ${pkg.packageManager} | scripts: ${scriptList}`,
    );
  }

  if (snapshot.topLevelEntries.length > 0) {
    sections.push(`Top-level entries: ${snapshot.topLevelEntries.join(", ")}`);
  }

  if (snapshot.skills.length > 0) {
    const skillLines = snapshot.skills.map(
      (skill) => `- ${skill.name}: ${skill.description} (use read on '${skill.relativePath}')`,
    );
    sections.push(`Available workspace skills:\n${skillLines.join("\n")}`);
  }

  for (const file of snapshot.contextFiles) {
    sections.push(`Workspace guidance (${file.relativePath}):\n${file.content}`);
  }

  return sections.join("\n\n");
};
