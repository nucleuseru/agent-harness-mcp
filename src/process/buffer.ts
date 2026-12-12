import { Array as Arr, Number as Num, String as Str } from "effect";

import { stripAnsi } from "../shared/ansi";

export { stripAnsi };

export type ProcessStreamName = "stdout" | "stderr";

export interface OutputEntry {
  readonly seq: number;
  readonly stream: ProcessStreamName;
  readonly text: string;
}

interface StoredEntry extends OutputEntry {
  readonly byteLength: number;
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

const MAX_PENDING_BYTES = 64 * 1024;
const COMPACT_HEAD_THRESHOLD = 1_024;
const STREAM_ORDER: ReadonlyArray<ProcessStreamName> = ["stdout", "stderr"];

const utf8Encoder = new TextEncoder();
const utf8ByteLength = (text: string): number => utf8Encoder.encode(text).byteLength;

const collapseCarriageReturns = (line: string): string => {
  if (!Str.includes("\r")(line)) {
    return line;
  }
  const segments = Str.split("\r")(line);
  for (let index = segments.length - 1; index >= 0; index -= 1) {
    const segment = segments[index];
    if (segment !== undefined && segment.length > 0) {
      return segment;
    }
  }
  return "";
};

const sanitizeLine = (line: string): string => collapseCarriageReturns(stripAnsi(line));

export class ProcessOutputBuffer {
  private entries: Array<StoredEntry> = [];
  private head = 0;
  private readonly pending: Record<ProcessStreamName, string> = { stdout: "", stderr: "" };
  private readonly limits: ProcessBufferLimits;
  private readonly maxPendingBytes: number;
  private baseSeq = 0;
  private totalBytes = 0;

  constructor(limits: ProcessBufferLimits = DEFAULT_BUFFER_LIMITS) {
    this.limits = limits;
    this.maxPendingBytes = Num.clamp(limits.maxBytes, { minimum: 1, maximum: MAX_PENDING_BYTES });
  }

  private get entryCount(): number {
    return this.entries.length - this.head;
  }

  get nextCursor(): number {
    return this.baseSeq + this.entryCount;
  }

  append(stream: ProcessStreamName, chunk: string): number {
    if (chunk.length === 0) {
      return 0;
    }
    const normalized = Str.replaceAll("\r\n", "\n")(`${this.pending[stream]}${chunk}`);
    const parts = Str.split("\n")(normalized);
    let added = 0;
    for (let index = 0; index < parts.length - 1; index += 1) {
      this.pushLine(stream, parts[index] ?? "");
      added += 1;
    }
    const trailing = parts.at(-1) ?? "";
    if (trailing.length > 0 && utf8ByteLength(trailing) >= this.maxPendingBytes) {
      this.pushLine(stream, trailing);
      this.pending[stream] = "";
      added += 1;
    } else {
      this.pending[stream] = trailing;
    }
    if (added > 0) {
      this.evictOverflow();
    }
    return added;
  }

  flush(stream?: ProcessStreamName): number {
    const targets = stream === undefined ? STREAM_ORDER : [stream];
    let flushed = 0;
    for (const target of targets) {
      const raw = this.pending[target];
      if (raw.length > 0) {
        this.pending[target] = "";
        this.pushLine(target, raw);
        flushed += 1;
      }
    }
    if (flushed > 0) {
      this.evictOverflow();
    }
    return flushed;
  }

  read(options?: ReadBufferOptions): ReadBufferSlice {
    const requestedCursor = options?.cursor;
    const droppedEntries =
      requestedCursor !== undefined && requestedCursor < this.baseSeq
        ? this.baseSeq - requestedCursor
        : 0;

    const startOffset =
      requestedCursor === undefined ? 0 : Math.max(0, requestedCursor - this.baseSeq);
    const slice: Array<OutputEntry> = [];
    for (let index = this.head + startOffset; index < this.entries.length; index += 1) {
      const entry = this.entries[index];
      if (entry !== undefined) {
        slice.push({ seq: entry.seq, stream: entry.stream, text: entry.text });
      }
    }
    if (requestedCursor === undefined || requestedCursor <= this.nextCursor) {
      this.appendPendingPreview(slice);
    }

    const tailLines = options?.tailLines;
    const finalEntries =
      tailLines !== undefined && tailLines >= 0 && slice.length > tailLines
        ? slice.slice(slice.length - tailLines)
        : slice;

    return {
      entries: finalEntries,
      nextCursor: this.nextCursor,
      droppedEntries,
    };
  }

  matchesPattern(pattern: RegExp, fromCursor = 0): boolean {
    const startOffset = Math.max(0, fromCursor - this.baseSeq);
    for (let index = this.head + startOffset; index < this.entries.length; index += 1) {
      const entry = this.entries[index];
      if (entry !== undefined) {
        pattern.lastIndex = 0;
        if (pattern.test(entry.text)) {
          return true;
        }
      }
    }
    if (fromCursor <= this.nextCursor) {
      for (const stream of STREAM_ORDER) {
        const raw = this.pending[stream];
        if (raw.length > 0) {
          pattern.lastIndex = 0;
          if (pattern.test(sanitizeLine(raw))) {
            return true;
          }
        }
      }
    }
    return false;
  }

  private pushLine(stream: ProcessStreamName, rawLine: string): void {
    const text = sanitizeLine(rawLine);
    const byteLength = utf8ByteLength(text);
    this.entries.push({ seq: this.nextCursor, stream, text, byteLength });
    this.totalBytes += byteLength;
  }

  private appendPendingPreview(target: Array<OutputEntry>): void {
    for (const stream of STREAM_ORDER) {
      const raw = this.pending[stream];
      if (raw.length > 0) {
        const text = sanitizeLine(raw);
        if (text.length > 0) {
          target.push({ seq: this.nextCursor, stream, text });
        }
      }
    }
  }

  private evictOverflow(): void {
    while (
      this.entryCount > this.limits.maxEntries ||
      (this.totalBytes > this.limits.maxBytes && this.entryCount > 1)
    ) {
      const removed = this.entries[this.head];
      if (removed === undefined) {
        break;
      }
      this.head += 1;
      this.baseSeq += 1;
      this.totalBytes -= removed.byteLength;
    }
    if (
      this.head > 0 &&
      (this.head >= COMPACT_HEAD_THRESHOLD || this.head * 2 >= this.entries.length)
    ) {
      this.entries = this.entries.slice(this.head);
      this.head = 0;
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
