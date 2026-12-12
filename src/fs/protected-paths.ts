import { Array as Arr, Effect, type FileSystem, Option, type Path, String as Str } from "effect";

import { formatUnknownError, WorkspacePathError } from "../shared/errors";

const TEMPLATE_ENV_SUFFIXES = [".example", ".sample", ".template"] as const;
const SECRET_FILE_SUFFIXES = [".pem", ".key"] as const;

const isEnvFile = (name: string): boolean =>
  (name === ".env" || Str.startsWith(".env.")(name)) &&
  !Arr.some(TEMPLATE_ENV_SUFFIXES, (suffix) => Str.endsWith(suffix)(name));

const isGitProtected = (segments: ReadonlyArray<string>): boolean => {
  const gitIndex = Arr.findFirstIndex(segments, (segment) => segment === ".git");
  if (Option.isNone(gitIndex)) {
    return false;
  }
  const next = segments[gitIndex.value + 1];
  return next === undefined || next === "hooks" || next === "config";
};

const isHarnessProtected = (segments: ReadonlyArray<string>): boolean => {
  if (segments[0] !== ".harness") {
    return false;
  }
  return segments.length === 1 || segments[1] === "config.json";
};

const normalizeRelative = (raw: string): string =>
  Str.replaceAll(
    /^\/+|\/+$/gu,
    "",
  )(Str.replaceAll(/^\.\//gu, "")(Str.replaceAll("\\", "/")(Str.trim(raw))));

const globToRegExp = (pattern: string): RegExp => {
  const escaped = Str.replaceAll(/[.+^${}()|[\]\\]/gu, "\\$&")(pattern);
  const withGlobStar = Str.replaceAll(
    "\\*\\*/",
    "(?:.*/)?",
  )(Str.replaceAll("**", ".*")(Str.replaceAll("*", "[^/]*")(escaped)));
  return new RegExp(`^${withGlobStar}$`, "u");
};

const matchesExtraProtected = (
  relativePath: string,
  extraProtectedPaths?: ReadonlyArray<string>,
): boolean => {
  if (extraProtectedPaths === undefined || extraProtectedPaths.length === 0) {
    return false;
  }
  const normalized = normalizeRelative(relativePath);
  if (normalized.length === 0) {
    return false;
  }
  for (const rawPattern of extraProtectedPaths) {
    const pattern = normalizeRelative(rawPattern);
    if (pattern.length === 0) {
      continue;
    }
    if (Str.includes("*")(pattern)) {
      if (globToRegExp(pattern).test(normalized)) {
        return true;
      }
      continue;
    }
    if (normalized === pattern || Str.startsWith(`${pattern}/`)(normalized)) {
      return true;
    }
  }
  return false;
};

export type ProtectedPathCheckInput =
  | string
  | {
      readonly relativePath: string;
      readonly extraProtectedPaths?: ReadonlyArray<string> | undefined;
    };

/**
 * True when a workspace-relative path must never be written, moved, or deleted through the
 * harness file tools: git hooks/config, harness config, dotenv files, key material, and any
 * configured extra protected paths.
 *
 * @stability unstable
 */
export const isProtectedWritePath = (input: ProtectedPathCheckInput): boolean => {
  const relativePath = typeof input === "string" ? input : input.relativePath;
  const extraProtectedPaths = typeof input === "string" ? undefined : input.extraProtectedPaths;
  const segments = Arr.filter(
    Str.split("/")(Str.replaceAll("\\", "/")(relativePath)),
    (segment) => segment.length > 0 && segment !== ".",
  );
  const name = Arr.last(segments);
  if (Option.isNone(name)) {
    return false;
  }
  const lowerName = Str.toLowerCase(name.value);
  return (
    isGitProtected(segments) ||
    isHarnessProtected(segments) ||
    isEnvFile(name.value) ||
    Arr.some(SECRET_FILE_SUFFIXES, (suffix) => Str.endsWith(suffix)(lowerName)) ||
    matchesExtraProtected(relativePath, extraProtectedPaths)
  );
};

/**
 * Rejects directory-level moves or recursive deletes when any descendant inside `safeDir`
 * matches a protected write path (skipping third-party `node_modules` subtrees).
 *
 * @stability unstable
 */
export const assertNoProtectedDescendants = Effect.fnUntraced(function* (params: {
  readonly fs: FileSystem.FileSystem;
  readonly pathService: Path.Path;
  readonly rootRealPath: string;
  readonly targetPath: string;
  readonly safeDir: string;
  readonly extraProtectedPaths?: ReadonlyArray<string> | undefined;
}): Effect.fn.Return<void, WorkspacePathError> {
  const { fs, pathService, rootRealPath, targetPath, safeDir, extraProtectedPaths } = params;
  const queue: Array<string> = [safeDir];

  while (queue.length > 0) {
    const current = queue.shift();
    if (current === undefined) {
      break;
    }
    const entries = yield* fs.readDirectoryEntries(current).pipe(
      Effect.mapError((error) =>
        WorkspacePathError.make({
          path: targetPath,
          root: rootRealPath,
          message: formatUnknownError(error),
        }),
      ),
    );
    for (const entry of entries) {
      const childPath = pathService.join(current, entry.name);
      const relative = pathService.relative(rootRealPath, childPath);
      if (isProtectedWritePath({ relativePath: relative, extraProtectedPaths })) {
        return yield* WorkspacePathError.make({
          path: targetPath,
          root: rootRealPath,
          message: `Path '${targetPath}' contains protected path '${relative}' and cannot be modified through the harness`,
        });
      }
      if (entry.type === "Directory" && entry.name !== "node_modules") {
        queue.push(childPath);
      }
    }
  }
});
