import { Effect, type FileSystem, Option, type Path, String as Str } from "effect";

import { WorkspacePathError } from "../shared/errors";
import {
  isNotFoundError,
  resolveContainedEntryPath,
  resolveContainedPath,
  toWorkspaceError,
} from "./ops";
import { assertNoProtectedDescendants } from "./protected-paths";

export interface MoveOptions {
  readonly overwrite?: boolean;
  readonly extraProtectedPaths?: ReadonlyArray<string> | undefined;
}

export interface RemoveOptions {
  readonly recursive?: boolean;
  readonly extraProtectedPaths?: ReadonlyArray<string> | undefined;
}

interface SharedMutationDeps {
  readonly fs: FileSystem.FileSystem;
  readonly pathService: Path.Path;
  readonly rootRealPath: string;
  readonly extraProtectedPaths?: ReadonlyArray<string> | undefined;
}

const assertSafeIfDirectory = (
  deps: SharedMutationDeps,
  targetPath: string,
  safePath: string,
  fileType: FileSystem.File.Type,
): Effect.Effect<void, WorkspacePathError> =>
  fileType === "Directory"
    ? assertNoProtectedDescendants({ ...deps, targetPath, safeDir: safePath })
    : Effect.void;

const optionalLstatType = (params: {
  readonly fs: FileSystem.FileSystem;
  readonly rootRealPath: string;
  readonly targetPath: string;
  readonly target: string;
}): Effect.Effect<Option.Option<FileSystem.File.Type>, WorkspacePathError> =>
  params.fs.lstat(params.target).pipe(
    Effect.map((info) => Option.some(info.type)),
    Effect.catch((error) =>
      isNotFoundError(error)
        ? Effect.succeedNone
        : Effect.fail(
            toWorkspaceError({
              rootRealPath: params.rootRealPath,
              targetPath: params.targetPath,
              error,
            }),
          ),
    ),
  );

const validateMoveEndpoints = (params: {
  readonly pathService: Path.Path;
  readonly rootRealPath: string;
  readonly sourcePath: string;
  readonly destinationPath: string;
  readonly safeSource: string;
  readonly safeDestination: string;
}): Effect.Effect<void, WorkspacePathError> => {
  const { pathService, rootRealPath, sourcePath, destinationPath, safeSource, safeDestination } =
    params;
  if (safeSource === rootRealPath) {
    return Effect.fail(
      WorkspacePathError.make({
        path: sourcePath,
        root: rootRealPath,
        message: "Cannot move the workspace root directory",
      }),
    );
  }
  if (safeDestination === rootRealPath) {
    return Effect.fail(
      WorkspacePathError.make({
        path: destinationPath,
        root: rootRealPath,
        message: "Cannot overwrite the workspace root directory",
      }),
    );
  }
  if (Str.startsWith(`${safeSource}${pathService.sep}`)(safeDestination)) {
    return Effect.fail(
      WorkspacePathError.make({
        path: destinationPath,
        root: rootRealPath,
        message: `Cannot move '${sourcePath}' inside itself ('${destinationPath}')`,
      }),
    );
  }
  return Effect.void;
};

const removeExistingDestination = Effect.fnUntraced(function* (
  params: SharedMutationDeps & {
    readonly destinationPath: string;
    readonly safeDestination: string;
    readonly fileType: FileSystem.File.Type;
  },
) {
  const { fs, rootRealPath, destinationPath, safeDestination, fileType } = params;
  yield* assertSafeIfDirectory(params, destinationPath, safeDestination, fileType);
  yield* fs
    .remove(safeDestination, { recursive: true, force: false })
    .pipe(
      Effect.mapError((error) =>
        toWorkspaceError({ rootRealPath, targetPath: destinationPath, error }),
      ),
    );
});

const prepareMoveDestination = Effect.fnUntraced(function* (
  params: SharedMutationDeps & {
    readonly destinationPath: string;
    readonly safeDestination: string;
    readonly overwrite: boolean;
  },
) {
  const { fs, pathService, rootRealPath, destinationPath, safeDestination, overwrite } = params;
  const destType = yield* optionalLstatType({
    fs,
    rootRealPath,
    targetPath: destinationPath,
    target: safeDestination,
  });
  if (!overwrite && Option.isSome(destType)) {
    return yield* WorkspacePathError.make({
      path: destinationPath,
      root: rootRealPath,
      message: `Destination '${destinationPath}' already exists (set overwrite=true to replace)`,
    });
  }
  const destParent = yield* resolveContainedPath({
    fs,
    pathService,
    rootRealPath,
    targetPath: pathService.dirname(safeDestination),
    options: { allowMissingLeaf: true },
  });
  yield* fs
    .makeDirectory(destParent, { recursive: true })
    .pipe(
      Effect.mapError((error) =>
        toWorkspaceError({ rootRealPath, targetPath: destinationPath, error }),
      ),
    );
  if (overwrite && Option.isSome(destType)) {
    yield* removeExistingDestination({ ...params, fileType: destType.value });
  }
});

interface MovePathParams {
  readonly fs: FileSystem.FileSystem;
  readonly pathService: Path.Path;
  readonly rootRealPath: string;
  readonly sourcePath: string;
  readonly destinationPath: string;
  readonly options?: MoveOptions | undefined;
}

const assertSourceSafeToMove = Effect.fnUntraced(function* (
  params: SharedMutationDeps & { readonly sourcePath: string; readonly safeSource: string },
) {
  const { fs, rootRealPath, sourcePath, safeSource } = params;
  const sourceStat = yield* fs
    .lstat(safeSource)
    .pipe(
      Effect.mapError((error) => toWorkspaceError({ rootRealPath, targetPath: sourcePath, error })),
    );
  yield* assertSafeIfDirectory(params, sourcePath, safeSource, sourceStat.type);
});

const resolveMutableEntry = (
  shared: SharedMutationDeps,
  targetPath: string,
  allowMissingLeaf: boolean,
): Effect.Effect<string, WorkspacePathError> =>
  resolveContainedEntryPath({
    ...shared,
    targetPath,
    options: { allowMissingLeaf, intent: "write", extraProtectedPaths: shared.extraProtectedPaths },
  });

/** @stability unstable */
export const moveContainedPath = Effect.fn("WorkspaceGuard.movePath")(function* (
  params: MovePathParams,
): Effect.fn.Return<{ readonly from: string; readonly to: string }, WorkspacePathError> {
  const { fs, pathService, rootRealPath, sourcePath, destinationPath, options } = params;
  const extraProtectedPaths = options?.extraProtectedPaths;
  const shared = { fs, pathService, rootRealPath, extraProtectedPaths };
  const safeSource = yield* resolveMutableEntry(shared, sourcePath, false);
  const safeDestination = yield* resolveMutableEntry(shared, destinationPath, true);
  yield* validateMoveEndpoints({
    pathService,
    rootRealPath,
    sourcePath,
    destinationPath,
    safeSource,
    safeDestination,
  });
  yield* assertSourceSafeToMove({ ...shared, sourcePath, safeSource });
  yield* prepareMoveDestination({
    ...shared,
    destinationPath,
    safeDestination,
    overwrite: options?.overwrite ?? false,
  });
  yield* fs
    .rename(safeSource, safeDestination)
    .pipe(
      Effect.mapError((error) =>
        toWorkspaceError({ rootRealPath, targetPath: destinationPath, error }),
      ),
    );
  return {
    from: pathService.relative(rootRealPath, safeSource),
    to: pathService.relative(rootRealPath, safeDestination),
  };
});

/** @stability unstable */
export const removeContainedPath = Effect.fn("WorkspaceGuard.removePath")(function* (params: {
  readonly fs: FileSystem.FileSystem;
  readonly pathService: Path.Path;
  readonly rootRealPath: string;
  readonly targetPath: string;
  readonly options?: RemoveOptions | undefined;
}): Effect.fn.Return<string, WorkspacePathError> {
  const { fs, pathService, rootRealPath, targetPath, options } = params;
  const extraProtectedPaths = options?.extraProtectedPaths;
  const mapErr = (error: unknown) => toWorkspaceError({ rootRealPath, targetPath, error });
  const safeTarget = yield* resolveMutableEntry(
    { fs, pathService, rootRealPath, extraProtectedPaths },
    targetPath,
    false,
  );
  if (safeTarget === rootRealPath) {
    return yield* WorkspacePathError.make({
      path: targetPath,
      root: rootRealPath,
      message: "Cannot delete the workspace root directory",
    });
  }
  const stat = yield* fs.lstat(safeTarget).pipe(Effect.mapError(mapErr));
  if (stat.type === "Directory" && options?.recursive !== true) {
    return yield* WorkspacePathError.make({
      path: targetPath,
      root: rootRealPath,
      message: `Path '${targetPath}' is a directory (set recursive=true to delete directories)`,
    });
  }
  yield* assertSafeIfDirectory(
    { fs, pathService, rootRealPath, extraProtectedPaths },
    targetPath,
    safeTarget,
    stat.type,
  );
  yield* fs
    .remove(safeTarget, { recursive: stat.type === "Directory", force: false })
    .pipe(Effect.mapError(mapErr));
  return pathService.relative(rootRealPath, safeTarget);
});
