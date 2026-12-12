import {
  Array as Arr,
  Effect,
  type FileSystem,
  Option,
  type Path,
  Predicate,
  Schema,
  String as Str,
} from "effect";

import { formatUnknownError, WorkspacePathError } from "../shared/errors";
import { isProtectedWritePath } from "./protected-paths";

export {
  moveContainedPath,
  type MoveOptions,
  removeContainedPath,
  type RemoveOptions,
} from "./mutation-ops";

export interface ResolvePathOptions {
  readonly allowMissingLeaf?: boolean;
  /** `write` additionally rejects protected paths (git hooks/config, dotenv files, keys). */
  readonly intent?: "read" | "write";
  readonly extraProtectedPaths?: ReadonlyArray<string> | undefined;
}

export interface ContainedPathResolver {
  readonly rootRealPath: string;
  readonly resolveContainedPath: (
    targetPath: string,
    options?: ResolvePathOptions,
  ) => Effect.Effect<string, WorkspacePathError>;
}

const isWorkspacePathError = Schema.is(WorkspacePathError);

export const isNotFoundError = (error: unknown): boolean =>
  Predicate.isObject(error) &&
  "_tag" in error &&
  error["_tag"] === "PlatformError" &&
  "reason" in error &&
  Predicate.isObject(error["reason"]) &&
  "_tag" in error["reason"] &&
  error["reason"]["_tag"] === "NotFound";

const isLexicallyInside = (pathService: Path.Path, root: string, target: string): boolean => {
  const relative = pathService.relative(root, target);
  return relative === "" || (!Str.startsWith("..")(relative) && !pathService.isAbsolute(relative));
};

export const toWorkspaceError = (params: {
  readonly rootRealPath: string;
  readonly targetPath: string;
  readonly error: unknown;
}): WorkspacePathError =>
  isWorkspacePathError(params.error)
    ? params.error
    : WorkspacePathError.make({
        path: params.targetPath,
        root: params.rootRealPath,
        message: formatUnknownError(params.error),
      });

const resolveExistingAncestor = (
  fs: FileSystem.FileSystem,
  pathService: Path.Path,
  rootRealPath: string,
  targetPath: string,
  target: string,
  tailSegments: ReadonlyArray<string> = [],
): Effect.Effect<
  { readonly realAncestor: string; readonly tailSegments: ReadonlyArray<string> },
  WorkspacePathError
> =>
  fs.realPath(target).pipe(
    Effect.map((realAncestor) => ({ realAncestor, tailSegments })),
    Effect.catch((error) => {
      if (!isNotFoundError(error)) {
        return Effect.fail(toWorkspaceError({ rootRealPath, targetPath, error }));
      }
      const parent = pathService.dirname(target);
      if (parent === target) {
        return Effect.fail(toWorkspaceError({ rootRealPath, targetPath, error }));
      }
      return resolveExistingAncestor(fs, pathService, rootRealPath, targetPath, parent, [
        pathService.basename(target),
        ...tailSegments,
      ]);
    }),
  );

const resolveMissingLeaf = (params: {
  readonly fs: FileSystem.FileSystem;
  readonly pathService: Path.Path;
  readonly rootRealPath: string;
  readonly targetPath: string;
  readonly candidate: string;
}): Effect.Effect<string, WorkspacePathError> =>
  resolveExistingAncestor(
    params.fs,
    params.pathService,
    params.rootRealPath,
    params.targetPath,
    params.candidate,
  ).pipe(
    Effect.filterOrFail(
      ({ realAncestor }) =>
        isLexicallyInside(params.pathService, params.rootRealPath, realAncestor),
      ({ realAncestor }) =>
        WorkspacePathError.make({
          path: params.targetPath,
          root: params.rootRealPath,
          message: `Resolved ancestor '${realAncestor}' escapes workspace root '${params.rootRealPath}'`,
        }),
    ),
    Effect.map(({ realAncestor, tailSegments }) =>
      params.pathService.join(realAncestor, ...tailSegments),
    ),
  );

/** @stability unstable */
export const assertSafeFindPattern = (params: {
  readonly pathService: Path.Path;
  readonly rootRealPath: string;
  readonly pattern: string;
}): Effect.Effect<string, WorkspacePathError> => {
  const { pathService, rootRealPath, pattern } = params;
  const normalized = Str.replaceAll("\\", "/")(pattern);
  if (
    pathService.isAbsolute(pattern) ||
    Str.startsWith("/")(normalized) ||
    /^[a-zA-Z]:\//u.test(normalized)
  ) {
    return Effect.fail(
      WorkspacePathError.make({
        path: pattern,
        root: rootRealPath,
        message: `Find pattern '${pattern}' must be relative to the workspace root`,
      }),
    );
  }

  if (Arr.contains(Str.split("/")(normalized), "..")) {
    return Effect.fail(
      WorkspacePathError.make({
        path: pattern,
        root: rootRealPath,
        message: `Find pattern '${pattern}' must not traverse parent directories ('..')`,
      }),
    );
  }

  return Effect.succeed(pattern);
};

interface ResolvePathParams {
  readonly fs: FileSystem.FileSystem;
  readonly pathService: Path.Path;
  readonly rootRealPath: string;
  readonly targetPath: string;
  readonly options?: ResolvePathOptions | undefined;
}

const resolveRealPath = Effect.fn("WorkspaceGuard.resolveRealPath")(function* (
  params: ResolvePathParams,
): Effect.fn.Return<string, WorkspacePathError> {
  const { fs, pathService, rootRealPath, targetPath, options } = params;
  const candidate = pathService.resolve(rootRealPath, targetPath);
  if (!isLexicallyInside(pathService, rootRealPath, candidate)) {
    return yield* WorkspacePathError.make({
      path: targetPath,
      root: rootRealPath,
      message: `Path '${targetPath}' escapes workspace root '${rootRealPath}'`,
    });
  }

  return yield* fs.realPath(candidate).pipe(
    Effect.filterOrFail(
      (realTarget) => isLexicallyInside(pathService, rootRealPath, realTarget),
      (realTarget) =>
        WorkspacePathError.make({
          path: targetPath,
          root: rootRealPath,
          message: `Resolved path '${realTarget}' escapes workspace root '${rootRealPath}'`,
        }),
    ),
    Effect.catch((error) => {
      if (isWorkspacePathError(error)) {
        return Effect.fail(error);
      }
      if (options?.allowMissingLeaf !== true || !isNotFoundError(error)) {
        return Effect.fail(toWorkspaceError({ rootRealPath, targetPath, error }));
      }
      return resolveMissingLeaf({ fs, pathService, rootRealPath, targetPath, candidate });
    }),
  );
});

const assertWritable = (params: {
  readonly pathService: Path.Path;
  readonly rootRealPath: string;
  readonly targetPath: string;
  readonly candidates: ReadonlyArray<string>;
  readonly extraProtectedPaths?: ReadonlyArray<string> | undefined;
}): Effect.Effect<void, WorkspacePathError> => {
  const { pathService, rootRealPath, targetPath, candidates, extraProtectedPaths } = params;
  const protectedHit = Arr.some(candidates, (candidate) =>
    isProtectedWritePath({
      relativePath: pathService.relative(rootRealPath, candidate),
      extraProtectedPaths,
    }),
  );
  return protectedHit
    ? Effect.fail(
        WorkspacePathError.make({
          path: targetPath,
          root: rootRealPath,
          message: `Path '${targetPath}' is protected and cannot be modified through the harness`,
        }),
      )
    : Effect.void;
};

/** @stability unstable */
export const resolveContainedPath = Effect.fn("WorkspaceGuard.resolveContainedPath")(function* (
  params: ResolvePathParams,
): Effect.fn.Return<string, WorkspacePathError> {
  const resolved = yield* resolveRealPath(params);
  if (params.options?.intent === "write") {
    const { pathService, rootRealPath, targetPath } = params;
    const lexical = pathService.resolve(rootRealPath, targetPath);
    yield* assertWritable({
      pathService,
      rootRealPath,
      targetPath,
      candidates: [lexical, resolved],
      extraProtectedPaths: params.options.extraProtectedPaths,
    });
  }
  return resolved;
});

/**
 * Confines a mutable entry path by its real parent directory while keeping the leaf symlink entry
 * un-dereferenced so move/delete operate on the link itself rather than its target.
 *
 * @stability unstable
 */
export const resolveContainedEntryPath = Effect.fn("WorkspaceGuard.resolveContainedEntryPath")(
  function* (params: ResolvePathParams): Effect.fn.Return<string, WorkspacePathError> {
    const { fs, pathService, rootRealPath, targetPath, options } = params;
    const candidate = pathService.resolve(rootRealPath, targetPath);
    if (!isLexicallyInside(pathService, rootRealPath, candidate)) {
      return yield* WorkspacePathError.make({
        path: targetPath,
        root: rootRealPath,
        message: `Path '${targetPath}' escapes workspace root '${rootRealPath}'`,
      });
    }
    if (candidate === rootRealPath) {
      return rootRealPath;
    }
    const parentReal = yield* resolveRealPath({
      fs,
      pathService,
      rootRealPath,
      targetPath: pathService.dirname(candidate),
      options: { allowMissingLeaf: options?.allowMissingLeaf ?? false },
    });
    const entryPath = pathService.join(parentReal, pathService.basename(candidate));
    if (options?.allowMissingLeaf !== true) {
      yield* fs
        .lstat(entryPath)
        .pipe(Effect.mapError((error) => toWorkspaceError({ rootRealPath, targetPath, error })));
    }
    if (options?.intent === "write") {
      const realTarget = yield* fs.realPath(entryPath).pipe(Effect.option);
      yield* assertWritable({
        pathService,
        rootRealPath,
        targetPath,
        candidates: [
          candidate,
          entryPath,
          ...(Option.isSome(realTarget) ? [realTarget.value] : []),
        ],
        extraProtectedPaths: options.extraProtectedPaths,
      });
    }
    return entryPath;
  },
);
