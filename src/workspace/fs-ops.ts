import * as fs from "node:fs/promises";
import * as path from "node:path";

import { Effect, Predicate } from "effect";

import { WorkspacePathError } from "./errors";

export interface ResolvePathOptions {
  readonly allowMissingLeaf?: boolean;
}

export interface MoveOptions {
  readonly overwrite?: boolean;
}

export interface RemoveOptions {
  readonly recursive?: boolean;
}

export const isLexicallyInside = (root: string, target: string): boolean => {
  const relative = path.relative(root, target);
  return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative));
};

export const isEnoent = (error: unknown): boolean =>
  Predicate.isObject(error) && "code" in error && error["code"] === "ENOENT";

export const toWorkspaceError = (
  rootRealPath: string,
  targetPath: string,
  error: unknown,
): WorkspacePathError =>
  error instanceof WorkspacePathError
    ? error
    : new WorkspacePathError({
        path: targetPath,
        root: rootRealPath,
        message: error instanceof Error ? error.message : String(error),
      });

const resolveExistingAncestor = async (
  target: string,
  tailSegments: ReadonlyArray<string> = [],
): Promise<{ readonly realAncestor: string; readonly tailSegments: ReadonlyArray<string> }> => {
  try {
    const realAncestor = await fs.realpath(target);
    return { realAncestor, tailSegments };
  } catch (error) {
    if (!isEnoent(error)) {
      throw error;
    }
    const parent = path.dirname(target);
    if (parent === target) {
      throw error;
    }
    return resolveExistingAncestor(parent, [path.basename(target), ...tailSegments]);
  }
};

export const assertSafeFindPattern = (rootRealPath: string, pattern: string): string => {
  const normalized = pattern.replaceAll("\\", "/");
  if (path.isAbsolute(pattern) || normalized.startsWith("/") || /^[a-zA-Z]:\//u.test(normalized)) {
    throw new WorkspacePathError({
      path: pattern,
      root: rootRealPath,
      message: `Find pattern '${pattern}' must be relative to the workspace root`,
    });
  }

  if (normalized.split("/").includes("..")) {
    throw new WorkspacePathError({
      path: pattern,
      root: rootRealPath,
      message: `Find pattern '${pattern}' must not traverse parent directories ('..')`,
    });
  }

  return pattern;
};

export const resolveContainedPathSync = async (
  rootRealPath: string,
  targetPath: string,
  options?: ResolvePathOptions,
): Promise<string> => {
  const candidate = path.resolve(rootRealPath, targetPath);
  if (!isLexicallyInside(rootRealPath, candidate)) {
    throw new WorkspacePathError({
      path: targetPath,
      root: rootRealPath,
      message: `Path '${targetPath}' escapes workspace root '${rootRealPath}'`,
    });
  }

  try {
    const realTarget = await fs.realpath(candidate);
    if (!isLexicallyInside(rootRealPath, realTarget)) {
      throw new WorkspacePathError({
        path: targetPath,
        root: rootRealPath,
        message: `Resolved path '${realTarget}' escapes workspace root '${rootRealPath}'`,
      });
    }
    return realTarget;
  } catch (error) {
    if (error instanceof WorkspacePathError) {
      throw error;
    }
    if (!options?.allowMissingLeaf || !isEnoent(error)) {
      throw error;
    }
    const { realAncestor, tailSegments } = await resolveExistingAncestor(candidate);
    if (!isLexicallyInside(rootRealPath, realAncestor)) {
      throw new WorkspacePathError({
        path: targetPath,
        root: rootRealPath,
        message: `Resolved ancestor '${realAncestor}' escapes workspace root '${rootRealPath}'`,
      });
    }
    return path.join(realAncestor, ...tailSegments);
  }
};

const pathExists = async (target: string): Promise<boolean> => {
  try {
    await fs.lstat(target);
    return true;
  } catch (error) {
    if (isEnoent(error)) {
      return false;
    }
    throw error;
  }
};

const validateMoveEndpoints = (
  rootRealPath: string,
  sourcePath: string,
  destinationPath: string,
  safeSource: string,
  safeDestination: string,
): Effect.Effect<void, WorkspacePathError> => {
  if (safeSource === rootRealPath) {
    return Effect.fail(
      new WorkspacePathError({
        path: sourcePath,
        root: rootRealPath,
        message: "Cannot move the workspace root directory",
      }),
    );
  }
  if (safeDestination === rootRealPath) {
    return Effect.fail(
      new WorkspacePathError({
        path: destinationPath,
        root: rootRealPath,
        message: "Cannot overwrite the workspace root directory",
      }),
    );
  }
  if (safeDestination.startsWith(`${safeSource}${path.sep}`)) {
    return Effect.fail(
      new WorkspacePathError({
        path: destinationPath,
        root: rootRealPath,
        message: `Cannot move '${sourcePath}' inside itself ('${destinationPath}')`,
      }),
    );
  }
  return Effect.void;
};

const performMove = async (
  rootRealPath: string,
  destinationPath: string,
  safeSource: string,
  safeDestination: string,
  overwrite: boolean,
): Promise<void> => {
  const exists = await pathExists(safeDestination);
  if (!overwrite && exists) {
    throw new WorkspacePathError({
      path: destinationPath,
      root: rootRealPath,
      message: `Destination '${destinationPath}' already exists (set overwrite=true to replace)`,
    });
  }
  const destParent = await resolveContainedPathSync(rootRealPath, path.dirname(safeDestination), {
    allowMissingLeaf: true,
  });
  await fs.mkdir(destParent, { recursive: true });
  if (overwrite && exists) {
    await fs.rm(safeDestination, { recursive: true, force: false });
  }
  await fs.rename(safeSource, safeDestination);
};

export const moveContainedPath = Effect.fn("WorkspaceGuard.movePath")(function* (
  rootRealPath: string,
  sourcePath: string,
  destinationPath: string,
  options?: MoveOptions,
) {
  const safeSource = yield* Effect.tryPromise({
    try: () => resolveContainedPathSync(rootRealPath, sourcePath),
    catch: (error) => toWorkspaceError(rootRealPath, sourcePath, error),
  });
  const safeDestination = yield* Effect.tryPromise({
    try: () => resolveContainedPathSync(rootRealPath, destinationPath, { allowMissingLeaf: true }),
    catch: (error) => toWorkspaceError(rootRealPath, destinationPath, error),
  });

  yield* validateMoveEndpoints(
    rootRealPath,
    sourcePath,
    destinationPath,
    safeSource,
    safeDestination,
  );

  yield* Effect.tryPromise({
    try: () =>
      performMove(
        rootRealPath,
        destinationPath,
        safeSource,
        safeDestination,
        options?.overwrite ?? false,
      ),
    catch: (error) => toWorkspaceError(rootRealPath, destinationPath, error),
  });

  return {
    from: path.relative(rootRealPath, safeSource),
    to: path.relative(rootRealPath, safeDestination),
  };
});

export const removeContainedPath = Effect.fn("WorkspaceGuard.removePath")(function* (
  rootRealPath: string,
  targetPath: string,
  options?: RemoveOptions,
) {
  const safeTarget = yield* Effect.tryPromise({
    try: () => resolveContainedPathSync(rootRealPath, targetPath),
    catch: (error) => toWorkspaceError(rootRealPath, targetPath, error),
  });

  if (safeTarget === rootRealPath) {
    return yield* new WorkspacePathError({
      path: targetPath,
      root: rootRealPath,
      message: "Cannot delete the workspace root directory",
    });
  }

  yield* Effect.tryPromise({
    try: async () => {
      const stat = await fs.lstat(safeTarget);
      if (stat.isDirectory()) {
        if (!options?.recursive) {
          throw new WorkspacePathError({
            path: targetPath,
            root: rootRealPath,
            message: `Path '${targetPath}' is a directory (set recursive=true to delete directories)`,
          });
        }
        await fs.rm(safeTarget, { recursive: true, force: false });
      } else {
        await fs.unlink(safeTarget);
      }
    },
    catch: (error) => toWorkspaceError(rootRealPath, targetPath, error),
  });

  return path.relative(rootRealPath, safeTarget);
});
