import {
  Array as Arr,
  Clock,
  Effect,
  type FileSystem,
  Option,
  Order,
  type Path,
  Result,
  String as Str,
} from "effect";
import { SecureRandom } from "effect/crypto";

/** @stability unstable */
export type CapStrategy = "head" | "head_tail";

/** @stability unstable */
export interface OutputPolicy {
  readonly maxBytes: number;
  readonly strategy: CapStrategy;
}

const SPILL_DIRECTORY = ".harness/outputs";
const MAX_SPILL_FILES = 50;
const HEAD_FRACTION = 0.3;
const SPILL_ID_LENGTH = 8;
const encoder = new TextEncoder();
const decoder = new TextDecoder();
const SPILL_FILE_PATTERN = /^[a-z_]+-(\d+)-[0-9a-f]{8}\.log$/u;

const decodeSlice = (bytes: Uint8Array): string =>
  Str.replaceAll(/\uFFFD+$/gu, "")(Str.replaceAll(/^\uFFFD+/gu, "")(decoder.decode(bytes)));

interface CappedText {
  readonly text: string;
  readonly totalBytes: number;
}

/** Applies a byte cap to `text`; returns `undefined` when the text already fits. */
/** @stability unstable */
export const capText = (input: {
  readonly text: string;
  readonly policy: OutputPolicy;
}): CappedText | undefined => {
  const { text, policy } = input;
  const bytes = encoder.encode(text);
  if (bytes.length <= policy.maxBytes) {
    return undefined;
  }
  const headBytes =
    policy.strategy === "head" ? policy.maxBytes : Math.floor(policy.maxBytes * HEAD_FRACTION);
  const tailBytes = policy.strategy === "head" ? 0 : policy.maxBytes - headBytes;
  const head = decodeSlice(bytes.slice(0, headBytes));
  if (tailBytes === 0) {
    return { text: head, totalBytes: bytes.length };
  }
  const tail = decodeSlice(bytes.slice(bytes.length - tailBytes));
  const marker = `\n\n[... ${bytes.length - headBytes - tailBytes} bytes omitted ...]\n\n`;
  return { text: `${head}${marker}${tail}`, totalBytes: bytes.length };
};

const spillTimestamp = (name: string): Option.Option<number> => {
  const match = SPILL_FILE_PATTERN.exec(name);
  return match?.[1] === undefined ? Option.none() : Option.some(Number(match[1]));
};

interface SpillEntry {
  readonly name: string;
  readonly at: number;
}

const newestFirst = Order.mapInput(Order.Number, (entry: SpillEntry) => -entry.at);

const pruneSpillFiles = Effect.fnUntraced(function* (
  fs: FileSystem.FileSystem,
  pathService: Path.Path,
  directory: string,
  maxFiles: number,
) {
  const names = yield* fs.readDirectory(directory);
  const dated = Arr.filterMap(names, (name) =>
    Option.match(spillTimestamp(name), {
      onNone: () => Result.failVoid,
      onSome: (at): Result.Result<SpillEntry> => Result.succeed({ name, at }),
    }),
  );
  const stale = Arr.drop(Arr.sort(dated, newestFirst), maxFiles);
  yield* Effect.forEach(
    stale,
    (entry) => fs.remove(pathService.join(directory, entry.name), { force: true }),
    { discard: true, concurrency: 1 },
  );
});

/** @stability unstable */
export interface SpillInput {
  readonly fs: FileSystem.FileSystem;
  readonly pathService: Path.Path;
  readonly rootRealPath: string;
  readonly tool: string;
  readonly text: string;
  readonly policy: OutputPolicy;
  readonly maxFiles?: number | undefined;
}

const ensureSpillGitignore = Effect.fnUntraced(function* (
  fs: FileSystem.FileSystem,
  pathService: Path.Path,
  directory: string,
) {
  const ignorePath = pathService.join(directory, ".gitignore");
  const exists = yield* fs.exists(ignorePath);
  if (!exists) {
    yield* fs.writeFileString(ignorePath, "*\n");
  }
});

const writeSpillFile = Effect.fnUntraced(function* (input: SpillInput) {
  const { fs, pathService, rootRealPath, tool, text } = input;
  const directory = pathService.join(rootRealPath, SPILL_DIRECTORY);
  const now = yield* Clock.currentTimeMillis;
  const id = Str.slice(0, SPILL_ID_LENGTH)(SecureRandom.uuidV4Unsafe());
  const fileName = `${tool}-${now}-${id}.log`;
  yield* fs.makeDirectory(directory, { recursive: true });
  yield* ensureSpillGitignore(fs, pathService, directory).pipe(Effect.ignore);
  yield* fs.writeFileString(pathService.join(directory, fileName), text);
  yield* pruneSpillFiles(fs, pathService, directory, input.maxFiles ?? MAX_SPILL_FILES).pipe(
    Effect.ignore,
  );
  return `${SPILL_DIRECTORY}/${fileName}`;
});

const truncationNotice = (input: SpillInput, totalBytes: number, saved: Option.Option<string>) => {
  const shown = `[Output truncated: showing ${input.policy.maxBytes} of ${totalBytes} bytes.`;
  return Option.match(saved, {
    onNone: () => `${shown} Full output could not be saved.]`,
    onSome: (relativePath) =>
      `${shown} Full output saved to ${relativePath}; use read with path="${relativePath}" and offset/limit to page through it.]`,
  });
};

/**
 * Caps `text` per policy. When truncated, the full text is spilled losslessly to
 * `.harness/outputs/` and a notice with a `read` pointer is appended.
 *
 * @stability unstable
 */
export const capWithSpill = Effect.fn("OutputSpill.capWithSpill")(function* (input: SpillInput) {
  const capped = capText({ text: input.text, policy: input.policy });
  if (capped === undefined) {
    return input.text;
  }
  const saved = yield* writeSpillFile(input).pipe(Effect.option);
  return `${capped.text}\n\n${truncationNotice(input, capped.totalBytes, saved)}`;
});
