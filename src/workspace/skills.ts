import type { Dirent } from "node:fs";
import * as fs from "node:fs/promises";
import * as path from "node:path";

import { parseFrontmatter } from "@earendil-works/pi-coding-agent";
import { Effect, Option } from "effect";

import type { WorkspaceGuard } from "./confinement";

const MAX_SKILLS = 30;

export interface SkillSummary {
  readonly name: string;
  readonly description: string;
  readonly relativePath: string;
}

const toPosix = (value: string): string => value.split(path.sep).join("/");

const resolveOptionalContained = (
  guard: WorkspaceGuard["Service"],
  target: string,
): Effect.Effect<Option.Option<string>> =>
  guard.resolveContainedPath(target).pipe(
    Effect.map(Option.some),
    Effect.catch(() => Effect.succeed(Option.none())),
  );

const readSkillFileSummary = Effect.fnUntraced(function* (
  guard: WorkspaceGuard["Service"],
  skillDir: string,
) {
  const safePathOption = yield* resolveOptionalContained(guard, path.join(skillDir, "SKILL.md"));
  if (Option.isNone(safePathOption)) {
    return Option.none<SkillSummary>();
  }

  const rawOption = yield* Effect.tryPromise(() => fs.readFile(safePathOption.value, "utf8")).pipe(
    Effect.map(Option.some),
    Effect.catch(() => Effect.succeed(Option.none())),
  );
  if (Option.isNone(rawOption)) {
    return Option.none<SkillSummary>();
  }

  const { frontmatter } = parseFrontmatter<{
    readonly name?: unknown;
    readonly description?: unknown;
  }>(rawOption.value);
  const name =
    typeof frontmatter.name === "string" && frontmatter.name.trim().length > 0
      ? frontmatter.name.trim()
      : path.basename(skillDir);
  const description =
    typeof frontmatter.description === "string" && frontmatter.description.trim().length > 0
      ? frontmatter.description.trim()
      : "Workspace skill";

  return Option.some<SkillSummary>({
    name,
    description,
    relativePath: toPosix(path.relative(guard.rootRealPath, safePathOption.value)),
  });
});

const collectChildSkillDirs = Effect.fnUntraced(function* (
  guard: WorkspaceGuard["Service"],
  dir: string,
  dirents: ReadonlyArray<Dirent>,
) {
  const dirs: Array<string> = [];
  for (const entry of dirents) {
    if (
      (!entry.isDirectory() && !entry.isSymbolicLink()) ||
      entry.name.startsWith(".") ||
      entry.name === "node_modules"
    ) {
      continue;
    }
    const nextSafe = yield* resolveOptionalContained(guard, path.join(dir, entry.name));
    if (Option.isSome(nextSafe)) {
      dirs.push(nextSafe.value);
    }
  }
  return dirs;
});

const collectSkillsFromRoot = Effect.fnUntraced(function* (
  guard: WorkspaceGuard["Service"],
  skillsRootRelative: string,
) {
  const safeRootOption = yield* resolveOptionalContained(guard, skillsRootRelative);
  if (Option.isNone(safeRootOption)) {
    return [] as Array<SkillSummary>;
  }

  const found: Array<SkillSummary> = [];
  const queue: Array<string> = [safeRootOption.value];

  while (queue.length > 0 && found.length < MAX_SKILLS) {
    const current = queue.shift();
    if (current === undefined) {
      break;
    }

    const dirents = yield* Effect.tryPromise(() =>
      fs.readdir(current, { withFileTypes: true }),
    ).pipe(Effect.catch(() => Effect.succeed([])));

    if (dirents.some((entry) => entry.name === "SKILL.md")) {
      const summary = yield* readSkillFileSummary(guard, current);
      if (Option.isSome(summary)) {
        found.push(summary.value);
      }
      continue;
    }

    const children = yield* collectChildSkillDirs(guard, current, dirents);
    queue.push(...children);
  }

  return found;
});

export const discoverWorkspaceSkills = Effect.fnUntraced(function* (
  guard: WorkspaceGuard["Service"],
) {
  const seen = new Set<string>();
  const skills: Array<SkillSummary> = [];

  for (const dir of [".agents/skills", ".claude/skills"] as const) {
    const loaded = yield* collectSkillsFromRoot(guard, dir);
    for (const skill of loaded) {
      if (!seen.has(skill.relativePath)) {
        seen.add(skill.relativePath);
        skills.push(skill);
      }
    }
  }

  return skills;
});
