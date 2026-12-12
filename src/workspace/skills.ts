import { parseFrontmatter } from "@earendil-works/pi-coding-agent";
import { Array as Arr, Effect, FileSystem, Option, Path, Predicate, String as Str } from "effect";

import type { WorkspaceGuard } from "./confinement";

const MAX_SKILLS = 30;

export interface SkillSummary {
  readonly name: string;
  readonly description: string;
  readonly relativePath: string;
}

const toPosix = (pathService: Path.Path, value: string): string =>
  Arr.join(Str.split(value, pathService.sep), "/");

const resolveOptionalContained = (
  guard: WorkspaceGuard["Service"],
  target: string,
): Effect.Effect<Option.Option<string>> =>
  guard.resolveContainedPath(target).pipe(
    Effect.asSome,
    Effect.orElseSucceed(() => Option.none<string>()),
  );

const readSkillFileSummary = Effect.fnUntraced(function* (
  fs: FileSystem.FileSystem,
  pathService: Path.Path,
  guard: WorkspaceGuard["Service"],
  skillDir: string,
) {
  const safePathOption = yield* resolveOptionalContained(
    guard,
    pathService.join(skillDir, "SKILL.md"),
  );
  if (Option.isNone(safePathOption)) {
    return Option.none<SkillSummary>();
  }

  const rawOption = yield* fs.readFileString(safePathOption.value, "utf8").pipe(
    Effect.asSome,
    Effect.orElseSucceed(() => Option.none<string>()),
  );
  if (Option.isNone(rawOption)) {
    return Option.none<SkillSummary>();
  }

  const { frontmatter } = parseFrontmatter<{
    readonly name?: unknown;
    readonly description?: unknown;
  }>(rawOption.value);
  const name =
    Predicate.isString(frontmatter.name) && Str.trim(frontmatter.name).length > 0
      ? Str.trim(frontmatter.name)
      : pathService.basename(skillDir);
  const description =
    Predicate.isString(frontmatter.description) && Str.trim(frontmatter.description).length > 0
      ? Str.trim(frontmatter.description)
      : "Workspace skill";

  return Option.some<SkillSummary>({
    name,
    description,
    relativePath: toPosix(
      pathService,
      pathService.relative(guard.rootRealPath, safePathOption.value),
    ),
  });
});

const collectChildSkillDirs = Effect.fnUntraced(function* (
  pathService: Path.Path,
  guard: WorkspaceGuard["Service"],
  dir: string,
  dirents: ReadonlyArray<FileSystem.DirectoryEntry>,
) {
  const dirs: Array<string> = [];
  for (const entry of dirents) {
    if (
      (entry.type !== "Directory" && entry.type !== "SymbolicLink") ||
      Str.startsWith(".")(entry.name) ||
      entry.name === "node_modules"
    ) {
      continue;
    }
    const nextSafe = yield* resolveOptionalContained(guard, pathService.join(dir, entry.name));
    if (Option.isSome(nextSafe)) {
      dirs.push(nextSafe.value);
    }
  }
  return dirs;
});

const collectSkillsFromRoot = Effect.fnUntraced(function* (
  fs: FileSystem.FileSystem,
  pathService: Path.Path,
  guard: WorkspaceGuard["Service"],
  skillsRootRelative: string,
) {
  const safeRootOption = yield* resolveOptionalContained(guard, skillsRootRelative);
  if (Option.isNone(safeRootOption)) {
    return [] as Array<SkillSummary>;
  }

  const found: Array<SkillSummary> = [];
  const visited = new Set<string>([safeRootOption.value]);
  const queue: Array<string> = [safeRootOption.value];

  while (queue.length > 0 && found.length < MAX_SKILLS) {
    const current = queue.shift();
    if (current === undefined) {
      break;
    }

    const dirents = yield* fs
      .readDirectoryEntries(current)
      .pipe(Effect.orElseSucceed((): ReadonlyArray<FileSystem.DirectoryEntry> => []));

    if (Arr.some(dirents, (entry) => entry.name === "SKILL.md")) {
      const summary = yield* readSkillFileSummary(fs, pathService, guard, current);
      if (Option.isSome(summary)) {
        found.push(summary.value);
      }
      continue;
    }

    const children = yield* collectChildSkillDirs(pathService, guard, current, dirents);
    for (const child of children) {
      if (!visited.has(child)) {
        visited.add(child);
        queue.push(child);
      }
    }
  }

  return found;
});

/** @stability unstable */
export const discoverWorkspaceSkills = Effect.fnUntraced(function* (
  guard: WorkspaceGuard["Service"],
) {
  const fs = yield* FileSystem.FileSystem;
  const pathService = yield* Path.Path;
  const seen = new Set<string>();
  const skills: Array<SkillSummary> = [];

  for (const dir of [".agents/skills", ".claude/skills"] as const) {
    const loaded = yield* collectSkillsFromRoot(fs, pathService, guard, dir);
    for (const skill of loaded) {
      if (!seen.has(skill.relativePath)) {
        seen.add(skill.relativePath);
        skills.push(skill);
      }
    }
  }

  return skills;
});
