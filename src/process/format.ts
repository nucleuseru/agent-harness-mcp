import { Array as Arr, Effect, Function as Fn, Number as Num, Option, Schema } from "effect";

import { formatUnknownError } from "../shared/errors";

export const MAX_WAIT_MS = 30_000;

export class ProcessManagerError extends Schema.TaggedError<ProcessManagerError>()(
  "ProcessManagerError",
  {
    message: Schema.String,
  },
) {}

export const clampMs: {
  (fallback: number): (value: number | undefined) => number;
  (value: number | undefined, fallback: number): number;
} = Fn.dual(2, (value: number | undefined, fallback: number): number =>
  value === undefined || !Number.isFinite(value)
    ? fallback
    : Num.clamp(Math.floor(value), { minimum: 0, maximum: MAX_WAIT_MS }),
);

export const compileReadyRegex = (
  pattern: string | undefined,
): Effect.Effect<Option.Option<RegExp>, ProcessManagerError> =>
  pattern === undefined
    ? Effect.succeedNone
    : Effect.try({
        try: () => Option.some(new RegExp(pattern, "u")),
        catch: (error) =>
          ProcessManagerError.make({
            message: `Invalid readyPattern regex '${pattern}': ${formatUnknownError(error)}`,
          }),
      });

export type ProcessStatus = "running" | "exited";
export type StopSignal = "SIGTERM" | "SIGINT" | "SIGKILL";

export interface SpawnHandleInput {
  readonly id: string;
  readonly command: string;
  readonly execCommand?: string | undefined;
  readonly cwd: string;
  readonly displayCwd: string;
  readonly env?: Readonly<Record<string, string>> | undefined;
  readonly envAllowlist?: ReadonlyArray<string> | undefined;
}

export interface ProcessSnapshot {
  readonly status: ProcessStatus;
  readonly exitCode: number | null;
  readonly signal: string | null;
  readonly exitedAt: number | undefined;
  readonly stdinClosed: boolean;
  readonly nextCursor: number;
  readonly revision: number;
}

export interface WriteStdinOptions {
  readonly closeStdin?: boolean | undefined;
}

export interface StartProcessOptions {
  readonly command: string;
  readonly cwd?: string | undefined;
  readonly env?: Readonly<Record<string, string>> | undefined;
  readonly waitMs?: number | undefined;
  readonly readyPattern?: string | undefined;
  readonly readyTimeoutMs?: number | undefined;
}

export interface StartProcessResult {
  readonly id: string;
  readonly pid: number | undefined;
  readonly command: string;
  readonly cwd: string;
  readonly status: ProcessStatus;
  readonly exitCode: number | null;
  readonly signal: string | null;
  readonly readyMatched: boolean | undefined;
  readonly nextCursor: number;
  readonly droppedEntries: number;
  readonly output: string;
}

export interface ReadProcessOptions {
  readonly id: string;
  readonly cursor?: number | undefined;
  readonly tailLines?: number | undefined;
  readonly waitMs?: number | undefined;
}

export interface ReadProcessResult {
  readonly id: string;
  readonly pid: number | undefined;
  readonly status: ProcessStatus;
  readonly exitCode: number | null;
  readonly signal: string | null;
  readonly nextCursor: number;
  readonly droppedEntries: number;
  readonly output: string;
}

export interface WriteProcessOptions {
  readonly id: string;
  readonly input: string;
  readonly appendNewline?: boolean | undefined;
  readonly closeStdin?: boolean | undefined;
  readonly waitMs?: number | undefined;
}

export interface WriteProcessResult {
  readonly id: string;
  readonly pid: number | undefined;
  readonly status: ProcessStatus;
  readonly exitCode: number | null;
  readonly signal: string | null;
  readonly bytesWritten: number;
  readonly stdinClosed: boolean;
  readonly nextCursor: number;
  readonly output: string;
}

export interface ListProcessesOptions {
  readonly includeExited?: boolean | undefined;
}

export interface ProcessSummary {
  readonly id: string;
  readonly pid: number | undefined;
  readonly status: ProcessStatus;
  readonly exitCode: number | null;
  readonly signal: string | null;
  readonly uptimeMs: number;
  readonly cwd: string;
  readonly command: string;
}

export interface StopProcessOptions {
  readonly id: string;
  readonly signal?: StopSignal | undefined;
  readonly forceAfterMs?: number | undefined;
}

export interface StopProcessResult {
  readonly id: string;
  readonly pid: number | undefined;
  readonly status: ProcessStatus;
  readonly exitCode: number | null;
  readonly signal: string | null;
  readonly alreadyExited: boolean;
  readonly nextCursor: number;
  readonly output: string;
}

const formatExitStatus = (
  status: ProcessStatus,
  exitCode: number | null,
  signal: string | null,
): string => {
  if (status === "running") {
    return "running";
  }
  if (signal !== null) {
    return `exited (signal ${signal})`;
  }
  return `exited (code ${exitCode ?? "unknown"})`;
};

const formatDuration = (ms: number): string => {
  if (ms < 1_000) {
    return `${ms}ms`;
  }
  const seconds = Math.floor(ms / 1_000);
  if (seconds < 60) {
    return `${seconds}s`;
  }
  const minutes = Math.floor(seconds / 60);
  const remSeconds = seconds % 60;
  return `${minutes}m${remSeconds}s`;
};

const appendOutputSection = (lines: Array<string>, output: string, droppedEntries = 0): string => {
  if (droppedEntries > 0) {
    lines.push(`[Note: ${droppedEntries} older output line(s) evicted from ring buffer]`);
  }
  if (output.length > 0) {
    lines.push("", "Output:", output);
  } else {
    lines.push("", "Output: (none)");
  }
  return Arr.join(lines, "\n");
};

export const formatStartResult = (result: StartProcessResult): string => {
  const state = formatExitStatus(result.status, result.exitCode, result.signal);
  const lines = [
    `Started process ${result.id} (pid: ${result.pid ?? "unknown"}, status: ${state}, cursor: ${result.nextCursor})`,
    `cwd: ${result.cwd}`,
    `command: ${result.command}`,
  ];
  if (result.readyMatched !== undefined) {
    lines.push(`readyPattern: ${result.readyMatched ? "matched" : "timed out before matching"}`);
  }
  return appendOutputSection(lines, result.output, result.droppedEntries);
};

export const formatReadResult = (result: ReadProcessResult): string => {
  const state = formatExitStatus(result.status, result.exitCode, result.signal);
  const lines = [
    `Process ${result.id} (pid: ${result.pid ?? "unknown"}, status: ${state}, nextCursor: ${result.nextCursor})`,
  ];
  return appendOutputSection(lines, result.output, result.droppedEntries);
};

export const formatWriteResult = (result: WriteProcessResult): string => {
  const state = formatExitStatus(result.status, result.exitCode, result.signal);
  const stdinNote = result.stdinClosed ? ", stdin: closed" : "";
  const lines = [
    `Wrote ${result.bytesWritten} byte(s) to process ${result.id} (status: ${state}${stdinNote}, nextCursor: ${result.nextCursor})`,
  ];
  return appendOutputSection(lines, result.output);
};

export const formatListResult = (processes: ReadonlyArray<ProcessSummary>): string => {
  if (processes.length === 0) {
    return "No managed processes.";
  }
  const rows = Arr.map(processes, (proc) => {
    const state = formatExitStatus(proc.status, proc.exitCode, proc.signal);
    return `- ${proc.id} | ${state} | pid=${proc.pid ?? "-"} | uptime=${formatDuration(proc.uptimeMs)} | cwd=${proc.cwd} | ${proc.command}`;
  });
  return `Managed processes (${processes.length}):\n${Arr.join(rows, "\n")}`;
};

export const formatStopResult = (result: StopProcessResult): string => {
  const state = formatExitStatus(result.status, result.exitCode, result.signal);
  const prefix = result.alreadyExited ? "Process was already stopped" : "Stopped process";
  const lines = [
    `${prefix} ${result.id} (pid: ${result.pid ?? "unknown"}, status: ${state}, cursor: ${result.nextCursor})`,
  ];
  return appendOutputSection(lines, result.output);
};
