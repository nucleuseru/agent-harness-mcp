import { Effect } from "effect";

import type { BrowserCaptureResult } from "../../browser/errors";
import { BrowserManager } from "../../browser/manager";
import { ToolMiddleware } from "../middleware/tool-middleware";
import {
  BrowserToolkit,
  type BrowserActParams,
  type BrowserOpenParams,
  type BrowserSnapshotParams,
} from "./browser-definitions";
import { mapToolError, type MultimodalResultType } from "./read-definitions";

export { BrowserToolkit };

const toMultimodalOutput = (capture: BrowserCaptureResult): MultimodalResultType =>
  capture.screenshot === undefined
    ? [{ type: "text" as const, text: capture.text }]
    : [
        { type: "text" as const, text: capture.text },
        { type: "image" as const, data: capture.screenshot, mimeType: "image/png" },
      ];

/** @stability unstable */
export const BrowserToolkitLayer = BrowserToolkit.toLayer(
  Effect.gen(function* () {
    const browser = yield* BrowserManager;
    const middleware = yield* ToolMiddleware;

    return BrowserToolkit.of({
      browser_open: middleware.blocks(
        "browser_open",
        Effect.fn("McpTools.browser_open")(function* (params: typeof BrowserOpenParams.Type) {
          return yield* browser.open(params).pipe(
            Effect.mapBoth({
              onSuccess: toMultimodalOutput,
              onFailure: mapToolError("browser_open"),
            }),
          );
        }),
      ),
      browser_act: middleware.blocks(
        "browser_act",
        Effect.fn("McpTools.browser_act")(function* (params: typeof BrowserActParams.Type) {
          return yield* browser.act(params).pipe(
            Effect.mapBoth({
              onSuccess: toMultimodalOutput,
              onFailure: mapToolError("browser_act"),
            }),
          );
        }),
      ),
      browser_snapshot: middleware.blocks(
        "browser_snapshot",
        Effect.fn("McpTools.browser_snapshot")(function* (
          params: typeof BrowserSnapshotParams.Type,
        ) {
          return yield* browser.snapshot(params).pipe(
            Effect.mapBoth({
              onSuccess: toMultimodalOutput,
              onFailure: mapToolError("browser_snapshot"),
            }),
          );
        }),
      ),
    });
  }),
);
