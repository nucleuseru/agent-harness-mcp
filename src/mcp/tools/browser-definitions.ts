import { Schema } from "effect";
import { Tool, Toolkit } from "effect/ai";

import { MultimodalResult, ToolExecutionError } from "./read-definitions";

const BrowserViewportSchema = Schema.Struct({
  width: Schema.Number.annotate({ description: "Viewport width in CSS pixels" }),
  height: Schema.Number.annotate({ description: "Viewport height in CSS pixels" }),
});

export const BrowserOpenParams = Schema.Struct({
  port: Schema.optional(
    Schema.Number.annotate({
      description:
        "Local port (1-65535); prefer port + path (+ optional host) over literal loopback URLs",
    }),
  ),
  path: Schema.optional(
    Schema.String.annotate({
      description: "URL path/query when 'port' is set (defaults to '/')",
    }),
  ),
  host: Schema.optional(
    Schema.String.annotate({
      description: "Hostname or IP when 'port' is set (defaults to '127.0.0.1')",
    }),
  ),
  url: Schema.optional(
    Schema.String.annotate({
      description:
        "Full URL (http, https, or workspace-confined file://); external hosts blocked unless configured",
    }),
  ),
  viewport: Schema.optional(
    BrowserViewportSchema.annotate({
      description: "Viewport size (defaults to 1280x720)",
    }),
  ),
  waitUntil: Schema.optional(
    Schema.Literals(["load", "domcontentloaded", "networkidle"]).annotate({
      description: "Navigation lifecycle event to wait for (defaults to 'load')",
    }),
  ),
  newTab: Schema.optional(
    Schema.Boolean.annotate({
      description: "Open in a new tab instead of reusing the active tab (defaults to false)",
    }),
  ),
  tabIndex: Schema.optional(
    Schema.Number.annotate({
      description: "Existing 0-based tab index to navigate",
    }),
  ),
  depth: Schema.optional(
    Schema.Number.annotate({
      description: "Optional ARIA snapshot tree depth limit",
    }),
  ),
  screenshot: Schema.optional(
    Schema.Boolean.annotate({
      description: "Include native PNG screenshot block in output (defaults to true)",
    }),
  ),
  saveScreenshotPath: Schema.optional(
    Schema.String.annotate({
      description:
        "Optional workspace-relative path under .harness/artifacts/ to write the PNG screenshot",
    }),
  ),
});

export const BrowserActionStepSchema = Schema.Struct({
  type: Schema.Literals([
    "click",
    "fill",
    "press",
    "select",
    "hover",
    "waitForSelector",
    "waitMs",
    "handleDialog",
    "evaluate",
    "close",
  ]).annotate({ description: "Browser interaction step type" }),
  ref: Schema.optional(
    Schema.String.annotate({
      description: "Playwright AI ARIA ref from snapshot (e.g. 'e2' or '[ref=e2]')",
    }),
  ),
  selector: Schema.optional(
    Schema.String.annotate({
      description: "CSS/Playwright selector alternative when 'ref' is not used",
    }),
  ),
  value: Schema.optional(
    Schema.String.annotate({ description: "Input text for 'fill' or single value for 'select'" }),
  ),
  values: Schema.optional(
    Schema.Array(Schema.String).annotate({ description: "Selected values list for 'select'" }),
  ),
  key: Schema.optional(
    Schema.String.annotate({ description: "Keyboard key for 'press' (e.g. 'Enter', 'Tab')" }),
  ),
  state: Schema.optional(
    Schema.Literals(["attached", "detached", "visible", "hidden"]).annotate({
      description: "Target state for 'waitForSelector' (defaults to 'visible')",
    }),
  ),
  timeoutMs: Schema.optional(
    Schema.Number.annotate({ description: "Step timeout in milliseconds (defaults to 10000)" }),
  ),
  ms: Schema.optional(
    Schema.Number.annotate({ description: "Delay duration in ms for 'waitMs' (max 30000)" }),
  ),
  accept: Schema.optional(
    Schema.Boolean.annotate({
      description:
        "Whether 'handleDialog' accepts (true, default) or dismisses (false) the next dialog",
    }),
  ),
  promptText: Schema.optional(
    Schema.String.annotate({
      description: "Optional prompt input when 'handleDialog' accepts a prompt",
    }),
  ),
  script: Schema.optional(
    Schema.String.annotate({ description: "JavaScript expression/function string for 'evaluate'" }),
  ),
  tabIndex: Schema.optional(
    Schema.Number.annotate({ description: "Target tab index for 'close'" }),
  ),
  button: Schema.optional(
    Schema.Literals(["left", "right", "middle"]).annotate({
      description: "Mouse button for 'click'",
    }),
  ),
  clickCount: Schema.optional(
    Schema.Number.annotate({ description: "Click count for 'click' (e.g. 2 for double-click)" }),
  ),
});

export const BrowserActParams = Schema.Struct({
  actions: Schema.Array(BrowserActionStepSchema).annotate({
    description: "Ordered list of browser actions to perform",
  }),
  tabIndex: Schema.optional(
    Schema.Number.annotate({ description: "Target tab index (defaults to active tab)" }),
  ),
  depth: Schema.optional(
    Schema.Number.annotate({ description: "Optional ARIA snapshot tree depth limit" }),
  ),
  screenshot: Schema.optional(
    Schema.Boolean.annotate({
      description: "Include native PNG screenshot after actions (defaults to false to save tokens)",
    }),
  ),
  saveScreenshotPath: Schema.optional(
    Schema.String.annotate({
      description: "Optional path under .harness/artifacts/ to save a PNG screenshot",
    }),
  ),
});

export const BrowserSnapshotParams = Schema.Struct({
  tabIndex: Schema.optional(
    Schema.Number.annotate({ description: "Target tab index (defaults to active tab)" }),
  ),
  ref: Schema.optional(
    Schema.String.annotate({ description: "Optional ARIA ref for targeted element capture" }),
  ),
  selector: Schema.optional(
    Schema.String.annotate({ description: "Optional CSS selector for targeted element capture" }),
  ),
  fullPage: Schema.optional(
    Schema.Boolean.annotate({
      description:
        "Capture full scrollable page instead of viewport (defaults to false; tall pages downscale screenshot resolution)",
    }),
  ),
  depth: Schema.optional(
    Schema.Number.annotate({ description: "Optional ARIA snapshot tree depth limit" }),
  ),
  includeAria: Schema.optional(
    Schema.Boolean.annotate({
      description: "Include AI-mode ARIA YAML snapshot (defaults to true)",
    }),
  ),
  clearLogs: Schema.optional(
    Schema.Boolean.annotate({
      description:
        "Clear buffered console, network, and dialog logs after reading (defaults to false)",
    }),
  ),
  screenshot: Schema.optional(
    Schema.Boolean.annotate({
      description: "Include native PNG screenshot block (defaults to true)",
    }),
  ),
  saveScreenshotPath: Schema.optional(
    Schema.String.annotate({
      description: "Optional path under .harness/artifacts/ to save the PNG screenshot",
    }),
  ),
});

/** @stability unstable */
export const BrowserOpenTool = Tool.make("browser_open", {
  description:
    "Open a local web app URL or confined file:// page in headless Chromium, returning AI-mode ARIA snapshot with [ref=...], console/network/dialog telemetry, and optional PNG screenshot.",
  parameters: BrowserOpenParams,
  success: MultimodalResult,
  failure: ToolExecutionError,
}).annotate(Tool.OpenWorld, true);

/** @stability unstable */
export const BrowserActTool = Tool.make("browser_act", {
  description:
    "Execute ordered browser steps (click, fill, press, select, hover, waitForSelector, waitMs, handleDialog, evaluate, close) using ARIA [ref=...] or CSS selectors, returning telemetry deltas and ARIA diff.",
  parameters: BrowserActParams,
  success: MultimodalResult,
  failure: ToolExecutionError,
})
  .annotate(Tool.Destructive, true)
  .annotate(Tool.OpenWorld, true);

/** @stability unstable */
export const BrowserSnapshotTool = Tool.make("browser_snapshot", {
  description:
    "Inspect the active or target browser tab (or element ref/selector) returning AI-mode ARIA YAML, buffered console/network/dialog diagnostics, and optional native PNG screenshot.",
  parameters: BrowserSnapshotParams,
  success: MultimodalResult,
  failure: ToolExecutionError,
})
  .annotate(Tool.Readonly, true)
  .annotate(Tool.OpenWorld, true);

/** @stability unstable */
export const BrowserToolkit = Toolkit.make(BrowserOpenTool, BrowserActTool, BrowserSnapshotTool);
