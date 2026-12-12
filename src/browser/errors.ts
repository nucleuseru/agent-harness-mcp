import type { Effect, FileSystem, Path } from "effect";
import { Schema, String as Str } from "effect";

import { capWithSpill } from "../workspace/output-spill";

export const DEFAULT_VIEWPORT = { width: 1280, height: 720 } as const;
export const DEFAULT_ACTION_TIMEOUT_MS = 10_000;
export const DEFAULT_NAV_TIMEOUT_MS = 15_000;
export const MAX_ARIA_BYTES = 12 * 1024;
export const MAX_TABS = 8;

export class BrowserError extends Schema.TaggedError<BrowserError>()("BrowserError", {
  message: Schema.String,
}) {}

export type WaitUntilState = "load" | "domcontentloaded" | "networkidle";

export interface BrowserUrlTarget {
  readonly port?: number | undefined;
  readonly path?: string | undefined;
  readonly host?: string | undefined;
  readonly url?: string | undefined;
}

export interface BrowserOpenInput extends BrowserUrlTarget {
  readonly viewport?: { readonly width: number; readonly height: number } | undefined;
  readonly waitUntil?: WaitUntilState | undefined;
  readonly newTab?: boolean | undefined;
  readonly tabIndex?: number | undefined;
  readonly depth?: number | undefined;
  readonly screenshot?: boolean | undefined;
  readonly saveScreenshotPath?: string | undefined;
}

export type BrowserActionType =
  | "click"
  | "fill"
  | "press"
  | "select"
  | "hover"
  | "waitForSelector"
  | "waitMs"
  | "handleDialog"
  | "evaluate"
  | "close";

export interface BrowserActionStep {
  readonly type: BrowserActionType;
  readonly ref?: string | undefined;
  readonly selector?: string | undefined;
  readonly value?: string | undefined;
  readonly values?: ReadonlyArray<string> | undefined;
  readonly key?: string | undefined;
  readonly state?: "attached" | "detached" | "visible" | "hidden" | undefined;
  readonly timeoutMs?: number | undefined;
  readonly ms?: number | undefined;
  readonly accept?: boolean | undefined;
  readonly promptText?: string | undefined;
  readonly script?: string | undefined;
  readonly tabIndex?: number | undefined;
  readonly button?: "left" | "right" | "middle" | undefined;
  readonly clickCount?: number | undefined;
}

export interface BrowserActInput {
  readonly actions: ReadonlyArray<BrowserActionStep>;
  readonly tabIndex?: number | undefined;
  readonly depth?: number | undefined;
  readonly screenshot?: boolean | undefined;
  readonly saveScreenshotPath?: string | undefined;
}

export interface BrowserSnapshotInput {
  readonly tabIndex?: number | undefined;
  readonly ref?: string | undefined;
  readonly selector?: string | undefined;
  readonly fullPage?: boolean | undefined;
  readonly depth?: number | undefined;
  readonly includeAria?: boolean | undefined;
  readonly clearLogs?: boolean | undefined;
  readonly screenshot?: boolean | undefined;
  readonly saveScreenshotPath?: string | undefined;
}

export interface BrowserCaptureResult {
  readonly text: string;
  readonly screenshot?: Uint8Array | undefined;
}

export interface TabSummary {
  readonly index: number;
  readonly url: string;
  readonly title: string;
  readonly active: boolean;
}

/** Normalizes `[ref=e2]`, `ref=e2`, `@e2`, or `e2` into a Playwright ref token. */
export const normalizeAriaRef = (raw: string): string => {
  const trimmed = Str.trim(raw);
  const bracketMatch = /^\[?ref=([^\]]+)\]?$/iu.exec(trimmed);
  if (bracketMatch?.[1] !== undefined) {
    return Str.trim(bracketMatch[1]);
  }
  return Str.startsWith("@")(trimmed) ? Str.slice(1)(trimmed) : trimmed;
};

/**
 * Caps AI ARIA snapshot YAML to 12 KB, spilling overflowing snapshots to `.harness/outputs/`.
 *
 * @stability unstable
 */
export const capAriaSnapshotText = (params: {
  readonly fs: FileSystem.FileSystem;
  readonly pathService: Path.Path;
  readonly rootRealPath: string;
  readonly yaml: string;
}): Effect.Effect<string> =>
  capWithSpill({
    fs: params.fs,
    pathService: params.pathService,
    rootRealPath: params.rootRealPath,
    tool: "browser_aria",
    text: params.yaml,
    policy: { maxBytes: MAX_ARIA_BYTES, strategy: "head" },
  });
