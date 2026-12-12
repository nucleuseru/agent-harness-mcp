import { Duration, Effect, Option, Schema, Stream, String as Str } from "effect";
import { ChildProcess, type ChildProcessSpawner } from "effect/process";

import { formatUnknownError } from "../shared/errors";
import { scrubbedHostEnv } from "./env-scrub";

const MAX_CAPTURE_BYTES = 2 * 1024 * 1024;
const utf8Decoder = new TextDecoder();

export class BashExecutionError extends Schema.TaggedError<BashExecutionError>()(
  "BashExecutionError",
  {
    message: Schema.String,
  },
) {}

/** @stability unstable */
export interface RunBashInput {
  readonly spawner: ChildProcessSpawner.ChildProcessSpawner["Service"];
  readonly cwd: string;
  readonly command: string;
  readonly timeoutSeconds?: number | undefined;
  readonly envAllowlist?: ReadonlyArray<string> | undefined;
  readonly prepareCommand?:
    | ((command: string) => Effect.Effect<string, { readonly message: string }>)
    | undefined;
}

const collectBoundedStream = Effect.fnUntraced(function* <E>(stream: Stream.Stream<Uint8Array, E>) {
  const chunks: Array<Uint8Array> = [];
  let capturedBytes = 0;
  let overflowBytes = 0;

  yield* stream.pipe(
    Stream.runForEach((chunk) =>
      Effect.sync(() => {
        if (capturedBytes >= MAX_CAPTURE_BYTES) {
          overflowBytes += chunk.byteLength;
          return;
        }
        const remaining = MAX_CAPTURE_BYTES - capturedBytes;
        if (chunk.byteLength <= remaining) {
          chunks.push(chunk);
          capturedBytes += chunk.byteLength;
        } else {
          chunks.push(chunk.subarray(0, remaining));
          capturedBytes += remaining;
          overflowBytes += chunk.byteLength - remaining;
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
  envAllowlist?: ReadonlyArray<string>,
) =>
  Effect.scoped(
    Effect.gen(function* () {
      const proc = ChildProcess.make(command, {
        cwd,
        shell: true,
        env: scrubbedHostEnv(envAllowlist),
        extendEnv: false,
      });
      const handle = yield* spawner.spawn(proc);
      const output = yield* collectBoundedStream(handle.all);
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
  const { spawner, cwd, command, timeoutSeconds, envAllowlist, prepareCommand } = input;
  if (Str.trim(command).length === 0) {
    return yield* BashExecutionError.make({ message: "command must not be empty" });
  }

  const effectiveCommand =
    prepareCommand === undefined
      ? command
      : yield* prepareCommand(command).pipe(
          Effect.mapError((error) => BashExecutionError.make({ message: error.message })),
        );

  const base = runCommand(spawner, cwd, effectiveCommand, envAllowlist);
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
