import { Array as Arr, String as Str } from "effect";

export type ProcessStreamName = "stdout" | "stderr";

export interface OutputEntry {
  readonly seq: number;
  readonly stream: ProcessStreamName;
  readonly text: string;
}

export interface ReadBufferOptions {
  readonly cursor?: number | undefined;
  readonly tailLines?: number | undefined;
}

export interface ReadBufferSlice {
  readonly entries: ReadonlyArray<OutputEntry>;
  readonly nextCursor: number;
  readonly droppedEntries: number;
}

export interface ProcessBufferLimits {
  readonly maxEntries: number;
  readonly maxBytes: number;
}

export const DEFAULT_BUFFER_LIMITS: ProcessBufferLimits = {
  maxEntries: 5_000,
  maxBytes: 512 * 1024,
};

const utf8Encoder = new TextEncoder();
const utf8ByteLength = (text: string): number => utf8Encoder.encode(text).byteLength;

const splitChunkLines = (chunk: string): ReadonlyArray<string> => {
  const normalized = Str.replaceAll("\r\n", "\n")(chunk);
  const parts: Array<string> = [...Str.split("\n")(normalized)];
  if (parts.length > 1 && parts.at(-1) === "") {
    parts.pop();
  }
  return parts;
};

export class ProcessOutputBuffer {
  private readonly entries: Array<OutputEntry> = [];
  private readonly limits: ProcessBufferLimits;
  private baseSeq = 0;
  private totalBytes = 0;

  constructor(limits: ProcessBufferLimits = DEFAULT_BUFFER_LIMITS) {
    this.limits = limits;
  }

  get nextCursor(): number {
    return this.baseSeq + this.entries.length;
  }

  append(stream: ProcessStreamName, chunk: string): number {
    if (chunk.length === 0) {
      return 0;
    }

    const lines = splitChunkLines(chunk);
    let added = 0;
    for (const text of lines) {
      const seq = this.nextCursor;
      this.entries.push({ seq, stream, text });
      this.totalBytes += utf8ByteLength(text);
      added += 1;
    }

    this.evictOverflow();
    return added;
  }

  read(options?: ReadBufferOptions): ReadBufferSlice {
    const requestedCursor = options?.cursor;
    const droppedEntries =
      requestedCursor !== undefined && requestedCursor < this.baseSeq
        ? this.baseSeq - requestedCursor
        : 0;

    const startOffset =
      requestedCursor === undefined ? 0 : Math.max(0, requestedCursor - this.baseSeq);
    let slice = this.entries.slice(startOffset);

    const tailLines = options?.tailLines;
    if (tailLines !== undefined && tailLines >= 0 && slice.length > tailLines) {
      slice = slice.slice(slice.length - tailLines);
    }

    return {
      entries: slice,
      nextCursor: this.nextCursor,
      droppedEntries,
    };
  }

  matchesPattern(pattern: RegExp, fromCursor = 0): boolean {
    const startOffset = Math.max(0, fromCursor - this.baseSeq);
    for (let index = startOffset; index < this.entries.length; index += 1) {
      const entry = this.entries[index];
      if (entry !== undefined) {
        pattern.lastIndex = 0;
        if (pattern.test(entry.text)) {
          return true;
        }
      }
    }
    return false;
  }

  private evictOverflow(): void {
    while (
      this.entries.length > this.limits.maxEntries ||
      (this.totalBytes > this.limits.maxBytes && this.entries.length > 1)
    ) {
      const removed = this.entries.shift();
      if (removed === undefined) {
        break;
      }
      this.baseSeq += 1;
      this.totalBytes -= utf8ByteLength(removed.text);
    }
  }
}

export const formatOutputEntries = (entries: ReadonlyArray<OutputEntry>): string =>
  Arr.join(
    Arr.map(entries, (entry) =>
      entry.stream === "stderr" ? `[stderr] ${entry.text}` : entry.text,
    ),
    "\n",
  );
