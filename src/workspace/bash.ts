import { Duration, Effect, Option, Schema, Stream, String as Str } from "effect";
import { ChildProcess, type ChildProcessSpawner } from "effect/process";

import { stripAnsi } from "../shared/ansi";
import { formatUnknownError } from "../shared/errors";
import { scrubbedHostEnv } from "./env-scrub";

const MAX_CAPTURE_BYTES = 2 * 1024 * 1024;
const utf8Decoder = new TextDecoder();

class BashExecutionError extends Schema.TaggedError<BashExecutionError>()("BashExecutionError", {
  message: Schema.String,
}) {}

interface RunBashInput {
  readonly spawner: ChildProcessSpawner.ChildProcessSpawner["Service"];
  readonly cwd: string;
  readonly command: string;
  readonly timeoutSeconds?: number | undefined;
  readonly prepareCommand?:
    | ((command: string) => Effect.Effect<string, { readonly message: string }>)
    | undefined;
  readonly onOutputLine?: ((line: string) => Effect.Effect<void>) | undefined;
}

const MAX_LINE_BUFFER_CHARS = 4_096;

/**
 * Extracts the latest complete non-empty line from a streaming chunk (supporting `\r\n`, `\n`,
 * and bare `\r` progress updates) while bounding the carry-over buffer to prevent unbounded growth.
 *
 * @stability unstable
 */
export const extractLastCompleteLine = (params: {
  readonly buffer: string;
  readonly chunkText: string;
}): { readonly nextBuffer: string; readonly latestLine: string | undefined } => {
  const combined = params.buffer + params.chunkText;
  const parts = Str.split(/\r\n|\n|\r/u)(combined);
  const rawNextBuffer = parts.pop() ?? "";
  const nextBuffer =
    rawNextBuffer.length <= MAX_LINE_BUFFER_CHARS
      ? rawNextBuffer
      : Str.slice(rawNextBuffer.length - MAX_LINE_BUFFER_CHARS)(rawNextBuffer);
  let latestLine: string | undefined;
  for (let i = parts.length - 1; i >= 0; i -= 1) {
    const cleaned = Str.trim(stripAnsi(parts[i] ?? ""));
    if (cleaned.length > 0) {
      latestLine = cleaned;
      break;
    }
  }
  return { nextBuffer, latestLine };
};

const collectBoundedStream = Effect.fnUntraced(function* <E>(
  stream: Stream.Stream<Uint8Array, E>,
  onOutputLine?: (line: string) => Effect.Effect<void>,
) {
  const chunks: Array<Uint8Array> = [];
  let capturedBytes = 0;
  let overflowBytes = 0;
  const lineDecoder = onOutputLine === undefined ? undefined : new TextDecoder();
  let lineBuffer = "";

  yield* stream.pipe(
    Stream.runForEach((chunk) =>
      Effect.gen(function* () {
        if (capturedBytes >= MAX_CAPTURE_BYTES) {
          overflowBytes += chunk.byteLength;
        } else {
          const remaining = MAX_CAPTURE_BYTES - capturedBytes;
          if (chunk.byteLength <= remaining) {
            chunks.push(chunk);
            capturedBytes += chunk.byteLength;
          } else {
            chunks.push(chunk.subarray(0, remaining));
            capturedBytes += remaining;
            overflowBytes += chunk.byteLength - remaining;
          }
        }
        if (onOutputLine !== undefined && lineDecoder !== undefined) {
          const decoded = lineDecoder.decode(chunk, { stream: true });
          const { nextBuffer, latestLine } = extractLastCompleteLine({
            buffer: lineBuffer,
            chunkText: decoded,
          });
          lineBuffer = nextBuffer;
          if (latestLine !== undefined) {
            yield* onOutputLine(latestLine).pipe(Effect.ignore);
          }
        }
      }),
    ),
  );

  const combined = new Uint8Array(capturedBytes);
  let offset = 0;
  for (const chunk of chunks) {
    combined.set(chunk, offset);
    offset += chunk.byteLength;
  }
  const text = utf8Decoder.decode(combined);
  return overflowBytes > 0
    ? `${text}\n\n[Capture limit reached: omitted ${overflowBytes} additional output byte(s) beyond ${MAX_CAPTURE_BYTES} bytes]`
    : text;
});

const runCommand = (
  spawner: ChildProcessSpawner.ChildProcessSpawner["Service"],
  cwd: string,
  command: string,
  onOutputLine?: (line: string) => Effect.Effect<void>,
) =>
  Effect.scoped(
    Effect.gen(function* () {
      const proc = ChildProcess.make(command, {
        cwd,
        shell: true,
        env: scrubbedHostEnv(),
        extendEnv: false,
      });
      const handle = yield* spawner.spawn(proc);
      const output = yield* collectBoundedStream(handle.all, onOutputLine);
      const exitCode = yield* handle.exitCode;
      return { output, exitCode: Number(exitCode) };
    }),
  ).pipe(
    Effect.mapError((error) => BashExecutionError.make({ message: formatUnknownError(error) })),
  );

const formatExitFailure = (output: string, exitCode: number): string => {
  const trimmed = Str.trimEnd(output);
  return trimmed.length > 0
    ? `${trimmed}\n\nCommand exited with code ${exitCode}`
    : `Command exited with code ${exitCode}`;
};

/**
 * Runs a shell command in `cwd` with scrubbed host environment variables and returns raw
 * combined output so `ToolMiddleware` can perform single-pass sanitization and workspace spill.
 *
 * @stability unstable
 */
export const runWorkspaceBash = Effect.fn("WorkspaceBash.run")(function* (
  input: RunBashInput,
): Effect.fn.Return<string, BashExecutionError> {
  const { spawner, cwd, command, timeoutSeconds, prepareCommand, onOutputLine } = input;
  if (Str.trim(command).length === 0) {
    return yield* BashExecutionError.make({ message: "command must not be empty" });
  }

  const effectiveCommand =
    prepareCommand === undefined
      ? command
      : yield* prepareCommand(command).pipe(
          Effect.mapError((error) => BashExecutionError.make({ message: error.message })),
        );

  const base = runCommand(spawner, cwd, effectiveCommand, onOutputLine);
  const hasTimeout =
    timeoutSeconds !== undefined && Number.isFinite(timeoutSeconds) && timeoutSeconds > 0;
  let outcome: Option.Option<{ readonly output: string; readonly exitCode: number }>;
  if (hasTimeout) {
    outcome = yield* base.pipe(Effect.timeoutOption(Duration.seconds(timeoutSeconds)));
  } else {
    const completed = yield* base;
    outcome = Option.some(completed);
  }

  if (Option.isNone(outcome)) {
    return yield* BashExecutionError.make({
      message: `Command timed out after ${timeoutSeconds} seconds`,
    });
  }

  const { output, exitCode } = outcome.value;
  if (exitCode !== 0) {
    return yield* BashExecutionError.make({ message: formatExitFailure(output, exitCode) });
  }
  return output.length > 0 ? output : "(no output)";
});
