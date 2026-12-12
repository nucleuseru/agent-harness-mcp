import { ByteSize, Context, Effect, FileSystem, Layer, Option, Ref, String as Str } from "effect";

export interface StaleFileError {
  readonly _tag: "StaleFileError";
  readonly path: string;
  readonly message: string;
}

const makeStaleFileError = (path: string, message: string): StaleFileError => ({
  _tag: "StaleFileError",
  path,
  message,
});

export interface FileFingerprint {
  readonly mtimeMs: number | undefined;
  readonly size: bigint;
}

export interface AssertFreshOptions {
  readonly allowMissing?: boolean | undefined;
}

export interface FileFingerprintsService {
  readonly record: (safePath: string) => Effect.Effect<void>;
  readonly assertFresh: (
    safePath: string,
    displayPath: string,
    options?: AssertFreshOptions,
  ) => Effect.Effect<void, StaleFileError>;
  readonly forget: (safePath: string) => Effect.Effect<void>;
}

const statFingerprint = (
  fs: FileSystem.FileSystem,
  safePath: string,
): Effect.Effect<Option.Option<FileFingerprint>> =>
  fs.stat(safePath).pipe(
    Effect.map((info) =>
      info.type === "File"
        ? Option.some<FileFingerprint>({
            mtimeMs: info.mtime.pipe(
              Option.map((date) => date.getTime()),
              Option.getOrUndefined,
            ),
            size: ByteSize.toBigInt(info.size),
          })
        : Option.none<FileFingerprint>(),
    ),
    Effect.orElseSucceed(() => Option.none<FileFingerprint>()),
  );

const matchesFingerprint = (a: FileFingerprint, b: FileFingerprint): boolean =>
  a.size === b.size && a.mtimeMs === b.mtimeMs;

const isSameOrDescendant = (key: string, target: string): boolean =>
  key === target || Str.startsWith(`${target}/`)(key) || Str.startsWith(`${target}\\`)(key);

const makeRecord =
  (fs: FileSystem.FileSystem, ref: Ref.Ref<Map<string, FileFingerprint>>) =>
  (safePath: string): Effect.Effect<void> =>
    statFingerprint(fs, safePath).pipe(
      Effect.flatMap((fpOption) =>
        Option.match(fpOption, {
          onNone: () => Effect.void,
          onSome: (fp) => Ref.update(ref, (current) => new Map([...current, [safePath, fp]])),
        }),
      ),
    );

const makeForget =
  (ref: Ref.Ref<Map<string, FileFingerprint>>) =>
  (safePath: string): Effect.Effect<void> =>
    Ref.update(ref, (current) => {
      let changed = false;
      const next = new Map<string, FileFingerprint>();
      for (const [key, value] of current.entries()) {
        if (isSameOrDescendant(key, safePath)) {
          changed = true;
        } else {
          next.set(key, value);
        }
      }
      return changed ? next : current;
    });

const makeAssertFresh = (
  fs: FileSystem.FileSystem,
  ref: Ref.Ref<Map<string, FileFingerprint>>,
  forget: (safePath: string) => Effect.Effect<void>,
) =>
  Effect.fnUntraced(function* (
    safePath: string,
    displayPath: string,
    options?: AssertFreshOptions,
  ): Effect.fn.Return<void, StaleFileError> {
    const stored = (yield* Ref.get(ref)).get(safePath);
    if (stored === undefined) {
      return;
    }
    const current = yield* statFingerprint(fs, safePath);
    if (Option.isNone(current)) {
      if (options?.allowMissing === true) {
        yield* forget(safePath);
        return;
      }
      return yield* Effect.fail(
        makeStaleFileError(
          displayPath,
          `File '${displayPath}' changed externally since it was last read; re-read it before modifying`,
        ),
      );
    }
    if (!matchesFingerprint(stored, current.value)) {
      return yield* Effect.fail(
        makeStaleFileError(
          displayPath,
          `File '${displayPath}' changed externally since it was last read; re-read it before modifying`,
        ),
      );
    }
  });

/**
 * Tracks `(mtimeMs, size)` fingerprints for files read through the harness so external
 * modifications are detected before `write`, `edit`, or `multi_edit`.
 *
 * @stability unstable
 */
export class FileFingerprints extends Context.Service<FileFingerprints, FileFingerprintsService>()(
  "web-agent-harness/workspace/file-fingerprints/FileFingerprints",
) {
  /** @stability unstable */
  static readonly layer: Layer.Layer<FileFingerprints, never, FileSystem.FileSystem> = Layer.effect(
    FileFingerprints,
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const ref = yield* Ref.make(new Map<string, FileFingerprint>());
      const forget = makeForget(ref);
      return FileFingerprints.of({
        record: makeRecord(fs, ref),
        assertFresh: makeAssertFresh(fs, ref, forget),
        forget,
      });
    }),
  );
}
