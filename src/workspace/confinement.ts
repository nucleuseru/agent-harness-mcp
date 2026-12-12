import {
  detectSupportedImageMimeTypeFromFile,
  type EditOperations,
  type GrepOperations,
  type LsOperations,
  type ReadOperations,
  type WriteOperations,
} from "@earendil-works/pi-coding-agent";
import { Context, Effect, FileSystem, Layer, Path } from "effect";

import {
  assertSafeFindPattern,
  moveContainedPath,
  type MoveOptions,
  removeContainedPath,
  type RemoveOptions,
  resolveContainedPath,
  type ResolvePathOptions,
  toWorkspaceError,
} from "../fs/ops";
import { WorkspacePathError } from "../shared/errors";

export { WorkspacePathError, type MoveOptions, type RemoveOptions, type ResolvePathOptions };

export interface ConfinedOperations {
  readonly read: ReadOperations;
  readonly write: WriteOperations;
  readonly edit: EditOperations;
  readonly ls: LsOperations;
  readonly grep: GrepOperations;
}

type PathAsserter = (
  targetPath: string,
  options?: ResolvePathOptions,
) => Effect.Effect<string, WorkspacePathError>;

type PromiseRunner = <A, E>(effect: Effect.Effect<A, E>) => Promise<A>;

const makeReadOperations = (
  assertPath: PathAsserter,
  fs: FileSystem.FileSystem,
  rootRealPath: string,
  runPromise: PromiseRunner,
): ReadOperations => ({
  readFile: (absolutePath) =>
    runPromise(
      assertPath(absolutePath).pipe(
        Effect.flatMap((safePath) => fs.readFile(safePath)),
        Effect.map((bytes) => Buffer.from(bytes)),
      ),
    ),
  access: (absolutePath) =>
    runPromise(
      assertPath(absolutePath).pipe(
        Effect.flatMap((safePath) => fs.access(safePath, { readable: true })),
      ),
    ),
  detectImageMimeType: (absolutePath) =>
    runPromise(
      assertPath(absolutePath).pipe(
        Effect.flatMap((safePath) =>
          Effect.tryPromise({
            try: () => detectSupportedImageMimeTypeFromFile(safePath),
            catch: (error) => toWorkspaceError({ rootRealPath, targetPath: absolutePath, error }),
          }),
        ),
      ),
    ),
});

const makeWriteOperations = (
  assertPath: PathAsserter,
  fs: FileSystem.FileSystem,
  runPromise: PromiseRunner,
): WriteOperations => ({
  writeFile: (absolutePath, content) =>
    runPromise(
      assertPath(absolutePath, { allowMissingLeaf: true, intent: "write" }).pipe(
        Effect.flatMap((safePath) => fs.writeFileString(safePath, content)),
      ),
    ),
  mkdir: (dir) =>
    runPromise(
      assertPath(dir, { allowMissingLeaf: true, intent: "write" }).pipe(
        Effect.flatMap((safeDir) => fs.makeDirectory(safeDir, { recursive: true })),
      ),
    ),
});

const makeEditOperations = (
  assertPath: PathAsserter,
  fs: FileSystem.FileSystem,
  runPromise: PromiseRunner,
): EditOperations => ({
  readFile: (absolutePath) =>
    runPromise(
      assertPath(absolutePath).pipe(
        Effect.flatMap((safePath) => fs.readFile(safePath)),
        Effect.map((bytes) => Buffer.from(bytes)),
      ),
    ),
  writeFile: (absolutePath, content) =>
    runPromise(
      assertPath(absolutePath, { allowMissingLeaf: true, intent: "write" }).pipe(
        Effect.flatMap((safePath) => fs.writeFileString(safePath, content)),
      ),
    ),
  access: (absolutePath) =>
    runPromise(
      assertPath(absolutePath, { intent: "write" }).pipe(
        Effect.flatMap((safePath) => fs.access(safePath, { readable: true, writable: true })),
      ),
    ),
});

const makeLsOperations = (
  assertPath: PathAsserter,
  fs: FileSystem.FileSystem,
  runPromise: PromiseRunner,
): LsOperations => ({
  exists: (absolutePath) =>
    runPromise(
      assertPath(absolutePath, { allowMissingLeaf: true }).pipe(
        Effect.flatMap((safePath) => fs.exists(safePath)),
      ),
    ),
  stat: (absolutePath) =>
    runPromise(
      assertPath(absolutePath).pipe(
        Effect.flatMap((safePath) => fs.stat(safePath)),
        Effect.map((info) => ({ isDirectory: () => info.type === "Directory" })),
      ),
    ),
  readdir: (absolutePath) =>
    runPromise(
      assertPath(absolutePath).pipe(Effect.flatMap((safePath) => fs.readDirectory(safePath))),
    ),
});

const makeGrepOperations = (
  assertPath: PathAsserter,
  fs: FileSystem.FileSystem,
  runPromise: PromiseRunner,
): GrepOperations => ({
  isDirectory: (absolutePath) =>
    runPromise(
      assertPath(absolutePath).pipe(
        Effect.flatMap((safePath) => fs.stat(safePath)),
        Effect.map((info) => info.type === "Directory"),
      ),
    ),
});

const createConfinedOperations = (params: {
  readonly fs: FileSystem.FileSystem;
  readonly pathService: Path.Path;
  readonly rootRealPath: string;
  readonly runPromise: PromiseRunner;
  readonly extraProtectedPaths: ReadonlyArray<string>;
}): ConfinedOperations => {
  const { fs, pathService, rootRealPath, runPromise, extraProtectedPaths } = params;
  const assertPath: PathAsserter = (targetPath, options) =>
    resolveContainedPath({
      fs,
      pathService,
      rootRealPath,
      targetPath,
      options: { ...options, extraProtectedPaths },
    });

  return {
    read: makeReadOperations(assertPath, fs, rootRealPath, runPromise),
    write: makeWriteOperations(assertPath, fs, runPromise),
    edit: makeEditOperations(assertPath, fs, runPromise),
    ls: makeLsOperations(assertPath, fs, runPromise),
    grep: makeGrepOperations(assertPath, fs, runPromise),
  };
};

export interface WorkspaceGuardOptions {
  readonly extraProtectedPaths?: ReadonlyArray<string> | undefined;
}

const buildGuardService = (params: {
  readonly fs: FileSystem.FileSystem;
  readonly pathService: Path.Path;
  readonly rootRealPath: string;
  readonly operations: ConfinedOperations;
  readonly extraProtectedPaths: ReadonlyArray<string>;
}) => {
  const { fs, pathService, rootRealPath, operations, extraProtectedPaths } = params;
  return WorkspaceGuard.of({
    rootRealPath,
    operations,
    resolveContainedPath: (targetPath, opts) =>
      resolveContainedPath({
        fs,
        pathService,
        rootRealPath,
        targetPath,
        options: { ...opts, extraProtectedPaths },
      }),
    assertFindPattern: (pattern) => assertSafeFindPattern({ pathService, rootRealPath, pattern }),
    movePath: (sourcePath, destinationPath, opts) =>
      moveContainedPath({
        fs,
        pathService,
        rootRealPath,
        sourcePath,
        destinationPath,
        options: { ...opts, extraProtectedPaths },
      }),
    removePath: (targetPath, opts) =>
      removeContainedPath({
        fs,
        pathService,
        rootRealPath,
        targetPath,
        options: { ...opts, extraProtectedPaths },
      }),
  });
};

const makeWorkspaceGuardService = Effect.fn("WorkspaceGuard.make")(function* (
  cwd: string,
  options?: WorkspaceGuardOptions,
) {
  const fs = yield* FileSystem.FileSystem;
  const pathService = yield* Path.Path;
  const runtimeContext = yield* Effect.context<never>();
  const runPromise: PromiseRunner = Effect.runPromiseWith(runtimeContext);
  const extraProtectedPaths = options?.extraProtectedPaths ?? [];

  const rootRealPath = yield* fs.realPath(pathService.resolve(cwd)).pipe(
    Effect.mapError((error) =>
      WorkspacePathError.make({
        path: cwd,
        root: cwd,
        message: `Failed to resolve workspace root '${cwd}': ${String(error)}`,
      }),
    ),
  );

  const operations = createConfinedOperations({
    fs,
    pathService,
    rootRealPath,
    runPromise,
    extraProtectedPaths,
  });

  return buildGuardService({ fs, pathService, rootRealPath, operations, extraProtectedPaths });
});

export interface WorkspaceGuardService {
  readonly rootRealPath: string;
  readonly operations: ConfinedOperations;
  readonly resolveContainedPath: (
    targetPath: string,
    options?: ResolvePathOptions,
  ) => Effect.Effect<string, WorkspacePathError>;
  readonly assertFindPattern: (pattern: string) => Effect.Effect<string, WorkspacePathError>;
  readonly movePath: (
    sourcePath: string,
    destinationPath: string,
    options?: MoveOptions,
  ) => Effect.Effect<{ readonly from: string; readonly to: string }, WorkspacePathError>;
  readonly removePath: (
    targetPath: string,
    options?: RemoveOptions,
  ) => Effect.Effect<string, WorkspacePathError>;
}

/** @stability unstable */
export class WorkspaceGuard extends Context.Service<WorkspaceGuard, WorkspaceGuardService>()(
  "web-agent-harness/workspace/confinement/WorkspaceGuard",
) {
  /** @stability unstable */
  static readonly layer = (
    cwd: string,
    options?: WorkspaceGuardOptions,
  ): Layer.Layer<WorkspaceGuard, WorkspacePathError, FileSystem.FileSystem | Path.Path> =>
    Layer.effect(WorkspaceGuard, makeWorkspaceGuardService(cwd, options));
}
