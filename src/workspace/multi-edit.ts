import { constants } from "node:fs";
import * as fs from "node:fs/promises";
import * as path from "node:path";

import { generateUnifiedPatch } from "@earendil-works/pi-coding-agent";
import { Effect, Result, Schema } from "effect";

import type { WorkspaceGuard } from "./confinement";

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
  readonly originalBuffer: Buffer;
  readonly nextContent: string;
  readonly editCount: number;
  readonly patch: string;
}

const normalizeLf = (text: string): string => text.replaceAll("\r\n", "\n").replaceAll("\r", "\n");

const splitBom = (text: string): { readonly bom: string; readonly body: string } =>
  text.startsWith("\uFEFF") ? { bom: "\uFEFF", body: text.slice(1) } : { bom: "", body: text };

const assertNoOverlaps = (
  displayPath: string,
  matches: ReadonlyArray<MatchedReplacement>,
): void => {
  for (let i = 1; i < matches.length; i += 1) {
    const prev = matches[i - 1];
    const curr = matches[i];
    if (prev !== undefined && curr !== undefined && prev.end > curr.start) {
      throw new MultiEditError({
        message: `Edits ${prev.editIndex} and ${curr.editIndex} overlap in '${displayPath}'`,
      });
    }
  }
};

const matchUniqueReplacements = (
  displayPath: string,
  baseLf: string,
  edits: ReadonlyArray<SingleEditSpec>,
): Array<MatchedReplacement> => {
  if (edits.length === 0) {
    throw new MultiEditError({ message: `File '${displayPath}' must have at least one edit` });
  }

  const matches: Array<MatchedReplacement> = [];
  for (const [index, edit] of edits.entries()) {
    const oldLf = normalizeLf(edit.oldText);
    const newLf = normalizeLf(edit.newText);
    if (oldLf.length === 0) {
      throw new MultiEditError({
        message: `File '${displayPath}' edits[${index}].oldText must not be empty`,
      });
    }

    const firstIdx = baseLf.indexOf(oldLf);
    if (firstIdx === -1) {
      throw new MultiEditError({
        message: `Could not find exact text for '${displayPath}' edits[${index}]`,
      });
    }
    if (baseLf.indexOf(oldLf, firstIdx + 1) !== -1) {
      throw new MultiEditError({
        message: `Found multiple occurrences for '${displayPath}' edits[${index}]; provide more surrounding context`,
      });
    }

    matches.push({
      editIndex: index,
      start: firstIdx,
      end: firstIdx + oldLf.length,
      newText: newLf,
    });
  }

  matches.sort((a, b) => a.start - b.start);
  assertNoOverlaps(displayPath, matches);
  return matches;
};

const applyEditsToText = (
  displayPath: string,
  originalText: string,
  edits: ReadonlyArray<SingleEditSpec>,
): { readonly nextText: string; readonly baseLf: string; readonly nextLf: string } => {
  const { bom, body } = splitBom(originalText);
  const usesCrlf = body.includes("\r\n");
  const baseLf = normalizeLf(body);
  const matches = matchUniqueReplacements(displayPath, baseLf, edits);

  let nextLf = baseLf;
  for (let i = matches.length - 1; i >= 0; i -= 1) {
    const match = matches[i];
    if (match !== undefined) {
      nextLf = `${nextLf.slice(0, match.start)}${match.newText}${nextLf.slice(match.end)}`;
    }
  }

  if (nextLf === baseLf) {
    throw new MultiEditError({ message: `No changes produced for '${displayPath}'` });
  }

  const restoredLineEndings = usesCrlf ? nextLf.replaceAll("\n", "\r\n") : nextLf;
  return { nextText: `${bom}${restoredLineEndings}`, baseLf, nextLf };
};

const prepareSingleFileEdit = Effect.fnUntraced(function* (
  guard: WorkspaceGuard["Service"],
  fileSpec: FileEditSpec,
  seenPaths: Set<string>,
) {
  const safePath = yield* guard
    .resolveContainedPath(fileSpec.path)
    .pipe(Effect.mapError((error) => new MultiEditError({ message: error.message })));

  if (seenPaths.has(safePath)) {
    return yield* new MultiEditError({
      message: `Duplicate file '${fileSpec.path}' in multi_edit; combine edits for the same file into one entry`,
    });
  }
  seenPaths.add(safePath);

  const displayPath = path.relative(guard.rootRealPath, safePath);

  return yield* Effect.tryPromise({
    try: async (): Promise<PreparedFileEdit> => {
      await fs.access(safePath, constants.R_OK | constants.W_OK);
      const originalBuffer = await fs.readFile(safePath);
      const { nextText, baseLf, nextLf } = applyEditsToText(
        displayPath,
        originalBuffer.toString("utf8"),
        fileSpec.edits,
      );
      return {
        displayPath,
        safePath,
        originalBuffer,
        nextContent: nextText,
        editCount: fileSpec.edits.length,
        patch: generateUnifiedPatch(displayPath, baseLf, nextLf, 3),
      };
    },
    catch: (error) =>
      error instanceof MultiEditError
        ? error
        : new MultiEditError({
            message: `Failed preparing '${fileSpec.path}': ${error instanceof Error ? error.message : String(error)}`,
          }),
  });
});

const rollbackCommitted = Effect.fnUntraced(function* (
  committed: ReadonlyArray<PreparedFileEdit>,
  writeError: unknown,
) {
  const rollbackFailures: Array<string> = [];
  for (let i = committed.length - 1; i >= 0; i -= 1) {
    const item = committed[i];
    if (item === undefined) {
      continue;
    }
    yield* Effect.tryPromise(() => fs.writeFile(item.safePath, item.originalBuffer)).pipe(
      Effect.catch((rollbackError) =>
        Effect.sync(() => {
          rollbackFailures.push(
            `${item.displayPath}: ${rollbackError instanceof Error ? rollbackError.message : String(rollbackError)}`,
          );
        }),
      ),
    );
  }

  const primaryMessage = writeError instanceof Error ? writeError.message : String(writeError);
  const rollbackNote =
    rollbackFailures.length === 0
      ? `Rolled back ${committed.length} file(s).`
      : `Rollback failed for: ${rollbackFailures.join("; ")}`;

  return yield* new MultiEditError({
    message: `multi_edit write failed: ${primaryMessage}. ${rollbackNote}`,
  });
});

const commitPreparedEdits = Effect.fnUntraced(function* (
  prepared: ReadonlyArray<PreparedFileEdit>,
) {
  const committed: Array<PreparedFileEdit> = [];
  for (const item of prepared) {
    const writeResult = yield* Effect.tryPromise(() =>
      fs.writeFile(item.safePath, item.nextContent, "utf8"),
    ).pipe(Effect.result);

    if (Result.isFailure(writeResult)) {
      return yield* rollbackCommitted(committed, writeResult.failure);
    }
    committed.push(item);
  }
});

export const applyAtomicMultiEdit = Effect.fn("Workspace.applyAtomicMultiEdit")(function* (
  guard: WorkspaceGuard["Service"],
  files: ReadonlyArray<FileEditSpec>,
) {
  if (files.length === 0) {
    return yield* new MultiEditError({ message: "multi_edit requires at least one file entry" });
  }

  const seenPaths = new Set<string>();
  const prepared: Array<PreparedFileEdit> = [];
  for (const fileSpec of files) {
    prepared.push(yield* prepareSingleFileEdit(guard, fileSpec, seenPaths));
  }

  yield* commitPreparedEdits(prepared);

  const totalEdits = prepared.reduce((acc, item) => acc + item.editCount, 0);
  const header = `Successfully edited ${prepared.length} file(s) (${totalEdits} replacement(s)).`;
  const diffs = prepared.map((item) => item.patch.trimEnd()).join("\n\n");
  return `${header}\n\n${diffs}`;
});
