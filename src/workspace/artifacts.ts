import {
  Array as Arr,
  Clock,
  Effect,
  type FileSystem,
  Option,
  Order,
  type Path,
  Schema,
  String as Str,
} from "effect";
import { SecureRandom } from "effect/crypto";

import { formatUnknownError } from "../shared/errors";
import type { WorkspaceGuard } from "./confinement";

export const ARTIFACTS_DIRECTORY = ".harness/artifacts";
const ARTIFACT_ID_LEN = 6;
const DEFAULT_LIST_LIMIT = 10;

export class ArtifactError extends Schema.TaggedError<ArtifactError>()("ArtifactError", {
  message: Schema.String,
}) {}

export type ArtifactKind = "verify" | "diff" | "evidence";

export interface ArtifactSummary {
  readonly relativePath: string;
  readonly sizeBytes: number;
  readonly mtimeMs: number;
}

const sanitizeBaseName = (raw: string): string => {
  const leaf = Str.replaceAll(/[/\\]+/gu, "-")(Str.trim(raw));
  const cleaned = Str.replaceAll(/[^a-zA-Z0-9._-]+/gu, "-")(leaf);
  return Str.replaceAll(/^-+|-+$/gu, "")(cleaned);
};

export const normalizeArtifactLinks = (
  links: ReadonlyArray<string> | undefined,
): Effect.Effect<ReadonlyArray<string>, ArtifactError> => {
  if (links === undefined || links.length === 0) {
    return Effect.succeed([]);
  }
  const normalized: Array<string> = [];
  for (const raw of links) {
    const clean = Str.replaceAll(/^\.\//gu, "")(Str.replaceAll("\\", "/")(Str.trim(raw)));
    if (
      clean.length === 0 ||
      Str.startsWith("/")(clean) ||
      Arr.contains(Str.split("/")(clean), "..") ||
      !Str.startsWith(`${ARTIFACTS_DIRECTORY}/`)(clean)
    ) {
      return Effect.fail(
        ArtifactError.make({
          message: `Artifact link '${raw}' must be a relative path under '${ARTIFACTS_DIRECTORY}/'`,
        }),
      );
    }
    normalized.push(clean);
  }
  return Effect.succeed(Arr.dedupe(normalized));
};

const buildArtifactRelativePath = Effect.fnUntraced(function* (params: {
  readonly kind: ArtifactKind;
  readonly extension: string;
  readonly name?: string | undefined;
}) {
  const ext = Str.startsWith(".")(params.extension) ? params.extension : `.${params.extension}`;
  if (params.name !== undefined && Str.trim(params.name).length > 0) {
    const safe = sanitizeBaseName(params.name);
    if (safe.length === 0) {
      return yield* ArtifactError.make({ message: "Artifact name must contain valid characters" });
    }
    const fileName = Str.endsWith(ext)(safe) ? safe : `${safe}${ext}`;
    return `${ARTIFACTS_DIRECTORY}/${fileName}`;
  }
  const now = yield* Clock.currentTimeMillis;
  const suffix = Str.slice(0, ARTIFACT_ID_LEN)(SecureRandom.uuidV4Unsafe());
  return `${ARTIFACTS_DIRECTORY}/${params.kind}-${now}-${suffix}${ext}`;
});

/**
 * Saves an evidence artifact (verification report, shadow-git diff, or diagnostic capture)
 * inside `.harness/artifacts/` and returns its workspace-relative path.
 *
 * @stability unstable
 */
export const saveEvidenceArtifact = Effect.fn("WorkspaceArtifacts.save")(function* (params: {
  readonly fs: FileSystem.FileSystem;
  readonly pathService: Path.Path;
  readonly guard: WorkspaceGuard["Service"];
  readonly kind: ArtifactKind;
  readonly extension: string;
  readonly content: string;
  readonly name?: string | undefined;
}): Effect.fn.Return<string, ArtifactError> {
  const { fs, pathService, guard, kind, extension, content, name } = params;
  const relativePath = yield* buildArtifactRelativePath({ kind, extension, name });
  const safePath = yield* guard
    .resolveContainedPath(relativePath, { allowMissingLeaf: true, intent: "write" })
    .pipe(Effect.mapError((error) => ArtifactError.make({ message: error.message })));

  yield* fs.makeDirectory(pathService.dirname(safePath), { recursive: true }).pipe(
    Effect.andThen(fs.writeFileString(safePath, content)),
    Effect.mapError((error) => ArtifactError.make({ message: formatUnknownError(error) })),
  );
  return relativePath;
});

/**
 * Saves raw binary evidence bytes (such as a PNG screenshot) to a caller-specified
 * workspace-relative path confined under `.harness/artifacts/`.
 *
 * @stability unstable
 */
export const saveEvidenceBytesAtPath = Effect.fn("WorkspaceArtifacts.saveBytes")(
  function* (params: {
    readonly fs: FileSystem.FileSystem;
    readonly pathService: Path.Path;
    readonly guard: WorkspaceGuard["Service"];
    readonly targetPath: string;
    readonly bytes: Uint8Array;
  }): Effect.fn.Return<string, ArtifactError> {
    const { fs, pathService, guard, targetPath, bytes } = params;
    const normalized = Str.replaceAll(
      /^\.\//gu,
      "",
    )(Str.replaceAll("\\", "/")(Str.trim(targetPath)));
    if (Str.endsWith("/")(normalized) || normalized === ARTIFACTS_DIRECTORY) {
      return yield* ArtifactError.make({
        message: `Artifact path '${targetPath}' must include a file name under '${ARTIFACTS_DIRECTORY}/'`,
      });
    }
    const [validated] = yield* normalizeArtifactLinks([normalized]);
    const relativePath = validated ?? normalized;
    const safePath = yield* guard
      .resolveContainedPath(relativePath, { allowMissingLeaf: true, intent: "write" })
      .pipe(Effect.mapError((error) => ArtifactError.make({ message: error.message })));

    yield* fs.makeDirectory(pathService.dirname(safePath), { recursive: true }).pipe(
      Effect.andThen(fs.writeFile(safePath, bytes)),
      Effect.mapError((error) => ArtifactError.make({ message: formatUnknownError(error) })),
    );
    return relativePath;
  },
);

const byNewestFirst = Order.mapInput(Order.Number, (entry: ArtifactSummary) => -entry.mtimeMs);

/**
 * Lists recent evidence artifacts stored in `.harness/artifacts/`.
 *
 * @stability unstable
 */
export const listEvidenceArtifacts = Effect.fn("WorkspaceArtifacts.list")(function* (params: {
  readonly fs: FileSystem.FileSystem;
  readonly pathService: Path.Path;
  readonly guard: WorkspaceGuard["Service"];
  readonly limit?: number | undefined;
}): Effect.fn.Return<ReadonlyArray<ArtifactSummary>> {
  const { fs, pathService, guard, limit = DEFAULT_LIST_LIMIT } = params;
  const dirOption = yield* guard.resolveContainedPath(ARTIFACTS_DIRECTORY).pipe(Effect.option);
  if (Option.isNone(dirOption)) {
    return [];
  }
  const entries = yield* fs
    .readDirectoryEntries(dirOption.value)
    .pipe(Effect.orElseSucceed((): ReadonlyArray<FileSystem.DirectoryEntry> => []));

  const items: Array<ArtifactSummary> = [];
  for (const entry of entries) {
    if (entry.type !== "File") {
      continue;
    }
    const stat = yield* fs.stat(pathService.join(dirOption.value, entry.name)).pipe(Effect.option);
    if (Option.isSome(stat)) {
      const mtimeMs = Option.match(stat.value.mtime, {
        onNone: () => 0,
        onSome: (date) => date.getTime(),
      });
      items.push({
        relativePath: `${ARTIFACTS_DIRECTORY}/${entry.name}`,
        sizeBytes: Number(stat.value.size),
        mtimeMs,
      });
    }
  }
  return Arr.take(Arr.sort(items, byNewestFirst), Math.max(1, limit));
});
