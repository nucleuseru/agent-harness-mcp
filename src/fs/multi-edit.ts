import { generateUnifiedPatch } from "@earendil-works/pi-coding-agent";
import {
  Array as Arr,
  Effect,
  type FileSystem,
  Option,
  Order,
  type Path,
  Result,
  Schema,
  String as Str,
} from "effect";

import { formatUnknownError } from "../shared/errors";
import type { ContainedPathResolver } from "./ops";

export class MultiEditError extends Schema.TaggedError<MultiEditError>()("MultiEditError", {
  message: Schema.String,
}) {}

export interface SingleEditSpec {
  readonly oldText: string;
  readonly newText: string;
}

export interface FileEditSpec {
  readonly path: string;
  readonly edits: ReadonlyArray<SingleEditSpec>;
}

interface MatchedReplacement {
  readonly editIndex: number;
  readonly start: number;
  readonly end: number;
  readonly newText: string;
}

interface PreparedFileEdit {
  readonly displayPath: string;
  readonly safePath: string;
  readonly originalBytes: Uint8Array;
  readonly nextContent: string;
  readonly editCount: number;
  readonly patch: string;
}

const byMatchStart: Order.Order<MatchedReplacement> = Order.mapInput(
  Order.Number,
  (match) => match.start,
);

const normalizeLf = (text: string): string =>
  Str.replaceAll("\r", "\n")(Str.replaceAll("\r\n", "\n")(text));

const splitBom = (text: string): { readonly bom: string; readonly body: string } =>
  Str.startsWith("\uFEFF")(text)
    ? { bom: "\uFEFF", body: Str.slice(1)(text) }
    : { bom: "", body: text };

const assertNoOverlaps = (
  displayPath: string,
  matches: ReadonlyArray<MatchedReplacement>,
): Effect.Effect<void, MultiEditError> => {
  for (let i = 1; i < matches.length; i += 1) {
    const prev = matches[i - 1];
    const curr = matches[i];
    if (prev !== undefined && curr !== undefined && prev.end > curr.start) {
      return Effect.fail(
        MultiEditError.make({
          message: `Edits ${prev.editIndex} and ${curr.editIndex} overlap in '${displayPath}'`,
        }),
      );
    }
  }
  return Effect.void;
};

const matchUniqueReplacements = Effect.fnUntraced(function* (
  displayPath: string,
  baseLf: string,
  edits: ReadonlyArray<SingleEditSpec>,
): Effect.fn.Return<ReadonlyArray<MatchedReplacement>, MultiEditError> {
  if (edits.length === 0) {
    return yield* MultiEditError.make({
      message: `File '${displayPath}' must have at least one edit`,
    });
  }

  const matches: Array<MatchedReplacement> = [];
  for (const [index, edit] of edits.entries()) {
    const oldLf = normalizeLf(edit.oldText);
    const newLf = normalizeLf(edit.newText);
    if (oldLf.length === 0) {
      return yield* MultiEditError.make({
        message: `File '${displayPath}' edits[${index}].oldText must not be empty`,
      });
    }

    const firstIdx = Str.indexOf(oldLf)(baseLf);
    if (Option.isNone(firstIdx)) {
      return yield* MultiEditError.make({
        message: `Could not find exact text for '${displayPath}' edits[${index}]`,
      });
    }
    if (Option.isSome(Str.indexOf(oldLf, firstIdx.value + 1)(baseLf))) {
      return yield* MultiEditError.make({
        message: `Found multiple occurrences for '${displayPath}' edits[${index}]; provide more surrounding context`,
      });
    }

    matches.push({
      editIndex: index,
      start: firstIdx.value,
      end: firstIdx.value + oldLf.length,
      newText: newLf,
    });
  }

  const sorted = Arr.sort(matches, byMatchStart);
  yield* assertNoOverlaps(displayPath, sorted);
  return sorted;
});

const applyEditsToText = Effect.fnUntraced(function* (
  displayPath: string,
  originalText: string,
  edits: ReadonlyArray<SingleEditSpec>,
): Effect.fn.Return<
  { readonly nextText: string; readonly baseLf: string; readonly nextLf: string },
  MultiEditError
> {
  const { bom, body } = splitBom(originalText);
  const usesCrlf = Str.includes("\r\n")(body);
  const baseLf = normalizeLf(body);
  const matches = yield* matchUniqueReplacements(displayPath, baseLf, edits);

  let nextLf = baseLf;
  for (let i = matches.length - 1; i >= 0; i -= 1) {
    const match = matches[i];
    if (match !== undefined) {
      nextLf = `${Str.slice(0, match.start)(nextLf)}${match.newText}${Str.slice(match.end)(nextLf)}`;
    }
  }

  if (nextLf === baseLf) {
    return yield* MultiEditError.make({ message: `No changes produced for '${displayPath}'` });
  }

  const restoredLineEndings = usesCrlf ? Str.replaceAll("\n", "\r\n")(nextLf) : nextLf;
  return { nextText: `${bom}${restoredLineEndings}`, baseLf, nextLf };
});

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
): Effect.fn.Return<PreparedFileEdit, MultiEditError> {
  const safePath = yield* guard
    .resolveContainedPath(fileSpec.path)
    .pipe(Effect.mapError((error) => MultiEditError.make({ message: error.message })));

  if (seenPaths.has(safePath)) {
    return yield* MultiEditError.make({
      message: `Duplicate file '${fileSpec.path}' in multi_edit; combine edits for the same file into one entry`,
    });
  }
  seenPaths.add(safePath);

  const displayPath = pathService.relative(guard.rootRealPath, safePath);
  const originalBytes = yield* readEditableBytes(fs, safePath, fileSpec.path);
  const originalText = new TextDecoder("utf8").decode(originalBytes);
  const { nextText, baseLf, nextLf } = yield* applyEditsToText(
    displayPath,
    originalText,
    fileSpec.edits,
  );

  return {
    displayPath,
    safePath,
    originalBytes,
    nextContent: nextText,
    editCount: fileSpec.edits.length,
    patch: generateUnifiedPatch(displayPath, baseLf, nextLf, 3),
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
}) {
  const { fs, pathService, guard, files } = params;
  if (files.length === 0) {
    return yield* MultiEditError.make({
      message: "multi_edit requires at least one file entry",
    });
  }

  const seenPaths = new Set<string>();
  const prepared = yield* Effect.forEach(
    files,
    (fileSpec) => prepareSingleFileEdit(fs, pathService, guard, fileSpec, seenPaths),
    { concurrency: 1 },
  );

  yield* commitPreparedEdits(fs, prepared);

  const totalEdits = Arr.reduce(prepared, 0, (acc, item) => acc + item.editCount);
  const header = `Successfully edited ${prepared.length} file(s) (${totalEdits} replacement(s)).`;
  const diffs = Arr.join(
    Arr.map(prepared, (item) => Str.trimEnd(item.patch)),
    "\n\n",
  );
  return `${header}\n\n${diffs}`;
});
