import { generateUnifiedPatch } from "@earendil-works/pi-coding-agent";
import {
  Array as Arr,
  Effect,
  type FileSystem,
  type Path,
  Result,
  Schema,
  String as Str,
} from "effect";

import { formatUnknownError } from "../shared/errors";
import { applyReplacementsToText, type SingleEditSpec } from "./edit-matching";
import type { ContainedPathResolver } from "./ops";

export type { SingleEditSpec };

export class MultiEditError extends Schema.TaggedError<MultiEditError>()("MultiEditError", {
  message: Schema.String,
}) {}

export interface FileEditSpec {
  readonly path: string;
  readonly edits: ReadonlyArray<SingleEditSpec>;
}

export interface FileFingerprintTracker {
  readonly record: (safePath: string) => Effect.Effect<void>;
  readonly assertFresh: (
    safePath: string,
    displayPath: string,
  ) => Effect.Effect<void, { readonly message: string }>;
}

interface PreparedFileEdit {
  readonly displayPath: string;
  readonly safePath: string;
  readonly originalBytes: Uint8Array;
  readonly nextContent: string;
  readonly editCount: number;
  readonly patch: string;
}

const readEditableBytes = Effect.fnUntraced(function* (
  fs: FileSystem.FileSystem,
  safePath: string,
  rawPath: string,
): Effect.fn.Return<Uint8Array, MultiEditError> {
  const mapPrepError = (error: { readonly message: string }) =>
    MultiEditError.make({ message: `Failed preparing '${rawPath}': ${error.message}` });

  yield* fs
    .access(safePath, { readable: true, writable: true })
    .pipe(Effect.mapError(mapPrepError));
  return yield* fs.readFile(safePath).pipe(Effect.mapError(mapPrepError));
});

const prepareSingleFileEdit = Effect.fnUntraced(function* (
  fs: FileSystem.FileSystem,
  pathService: Path.Path,
  guard: ContainedPathResolver,
  fileSpec: FileEditSpec,
  seenPaths: Set<string>,
  fingerprints?: FileFingerprintTracker,
): Effect.fn.Return<PreparedFileEdit, MultiEditError> {
  const safePath = yield* guard
    .resolveContainedPath(fileSpec.path, { intent: "write" })
    .pipe(Effect.mapError((error) => MultiEditError.make({ message: error.message })));

  if (seenPaths.has(safePath)) {
    return yield* MultiEditError.make({
      message: `Duplicate file '${fileSpec.path}' in multi_edit; combine edits for the same file into one entry`,
    });
  }
  seenPaths.add(safePath);

  if (fingerprints !== undefined) {
    yield* fingerprints
      .assertFresh(safePath, fileSpec.path)
      .pipe(Effect.mapError((error) => MultiEditError.make({ message: error.message })));
  }

  const displayPath = pathService.relative(guard.rootRealPath, safePath);
  const originalBytes = yield* readEditableBytes(fs, safePath, fileSpec.path);
  const originalText = new TextDecoder("utf8").decode(originalBytes);
  const applied = applyReplacementsToText({
    displayPath,
    originalText,
    edits: fileSpec.edits,
  });
  if (!applied.ok) {
    return yield* MultiEditError.make({ message: applied.message });
  }

  return {
    displayPath,
    safePath,
    originalBytes,
    nextContent: applied.nextText,
    editCount: fileSpec.edits.length,
    patch: generateUnifiedPatch(displayPath, applied.baseLf, applied.nextLf, 3),
  };
});

const rollbackCommitted = Effect.fnUntraced(function* (
  fs: FileSystem.FileSystem,
  committed: ReadonlyArray<PreparedFileEdit>,
  writeError: unknown,
) {
  const rollbackFailures: Array<string> = [];
  for (let i = committed.length - 1; i >= 0; i -= 1) {
    const item = committed[i];
    if (item === undefined) {
      continue;
    }
    yield* fs.writeFile(item.safePath, item.originalBytes).pipe(
      Effect.catch((rollbackError) =>
        Effect.sync(() => {
          rollbackFailures.push(`${item.displayPath}: ${rollbackError.message}`);
        }),
      ),
    );
  }

  const primaryMessage = formatUnknownError(writeError);
  const rollbackNote =
    rollbackFailures.length === 0
      ? `Rolled back ${committed.length} file(s).`
      : `Rollback failed for: ${Arr.join(rollbackFailures, "; ")}`;

  return yield* MultiEditError.make({
    message: `multi_edit write failed: ${primaryMessage}. ${rollbackNote}`,
  });
});

const commitPreparedEdits = Effect.fnUntraced(function* (
  fs: FileSystem.FileSystem,
  prepared: ReadonlyArray<PreparedFileEdit>,
) {
  const committed: Array<PreparedFileEdit> = [];
  for (const item of prepared) {
    const writeResult = yield* fs
      .writeFileString(item.safePath, item.nextContent)
      .pipe(Effect.result);

    if (Result.isFailure(writeResult)) {
      return yield* rollbackCommitted(fs, committed, writeResult.failure);
    }
    committed.push(item);
  }
});

/** @stability unstable */
export const applyAtomicMultiEdit = Effect.fn("Workspace.applyAtomicMultiEdit")(function* (params: {
  readonly fs: FileSystem.FileSystem;
  readonly pathService: Path.Path;
  readonly guard: ContainedPathResolver;
  readonly files: ReadonlyArray<FileEditSpec>;
  readonly fingerprints?: FileFingerprintTracker | undefined;
}) {
  const { fs, pathService, guard, files, fingerprints } = params;
  if (files.length === 0) {
    return yield* MultiEditError.make({
      message: "multi_edit requires at least one file entry",
    });
  }

  const seenPaths = new Set<string>();
  const prepared = yield* Effect.forEach(
    files,
    (fileSpec) => prepareSingleFileEdit(fs, pathService, guard, fileSpec, seenPaths, fingerprints),
    { concurrency: 1 },
  );

  yield* commitPreparedEdits(fs, prepared);
  if (fingerprints !== undefined) {
    yield* Effect.forEach(prepared, (item) => fingerprints.record(item.safePath), {
      discard: true,
      concurrency: 1,
    });
  }

  const totalEdits = Arr.reduce(prepared, 0, (acc, item) => acc + item.editCount);
  const header = `Successfully edited ${prepared.length} file(s) (${totalEdits} replacement(s)).`;
  const diffs = Arr.join(
    Arr.map(prepared, (item) => Str.trimEnd(item.patch)),
    "\n\n",
  );
  return `${header}\n\n${diffs}`;
});
