import { Effect, Option, String as Str } from "effect";
import type * as Playwright from "playwright-core";

import { formatUnknownError } from "../shared/errors";
import { saveEvidenceBytesAtPath } from "../workspace/artifacts";
import { resolveTargetLocator } from "./actions";
import {
  BrowserError,
  type BrowserSnapshotInput,
  capAriaSnapshotText,
  DEFAULT_ACTION_TIMEOUT_MS,
  DEFAULT_NAV_TIMEOUT_MS,
  type TabSummary,
} from "./errors";
import { assertAllowedBrowserUrl } from "./guard";
import type { BrowserDeps, BrowserRuntimeState } from "./session";

/** @stability unstable */
export const assertPageUrlAllowed = Effect.fnUntraced(function* (params: {
  readonly deps: BrowserDeps;
  readonly page: Playwright.Page;
  readonly fallbackError?: string | undefined;
}): Effect.fn.Return<void, BrowserError> {
  const blocked =
    params.deps.state.guardTracker?.consumeBlockedNavigation() ?? Option.none<string>();
  if (Option.isSome(blocked)) {
    return yield* BrowserError.make({ message: blocked.value });
  }
  const currentUrl = params.page.url();
  if (Str.startsWith("chrome-error:")(currentUrl) && params.fallbackError !== undefined) {
    return yield* BrowserError.make({ message: params.fallbackError });
  }
  const parsedOption = yield* Effect.try({
    try: () => new URL(currentUrl),
    catch: () => BrowserError.make({ message: `Invalid URL '${currentUrl}'` }),
  }).pipe(Effect.option);
  if (Option.isNone(parsedOption)) {
    return yield* BrowserError.make({
      message: params.fallbackError ?? `Blocked or invalid page URL '${currentUrl}'`,
    });
  }
  yield* assertAllowedBrowserUrl({
    parsedUrl: parsedOption.value,
    config: params.deps.config,
    guard: params.deps.guard,
  });
  if (params.fallbackError !== undefined) {
    return yield* BrowserError.make({ message: params.fallbackError });
  }
});

/**
 * Navigates a page to a URL and enforces allowed URL/redirect containment.
 *
 * @stability unstable
 */
export const gotoAndAssertUrl = Effect.fnUntraced(function* (params: {
  readonly deps: BrowserDeps;
  readonly page: Playwright.Page;
  readonly url: string;
  readonly waitUntil: "load" | "domcontentloaded" | "networkidle";
}) {
  const navError = yield* Effect.tryPromise({
    try: () =>
      params.page.goto(params.url, {
        waitUntil: params.waitUntil,
        timeout: DEFAULT_NAV_TIMEOUT_MS,
      }),
    catch: (error) => formatUnknownError(error),
  }).pipe(Effect.flip, Effect.option);

  yield* assertPageUrlAllowed({
    deps: params.deps,
    page: params.page,
    fallbackError: Option.getOrUndefined(navError),
  });
});

/**
 * Follows a deferred safe main-frame redirect or asserts the current page URL.
 *
 * @stability unstable
 */
export const syncAndVerifyPageUrl = Effect.fnUntraced(function* (params: {
  readonly deps: BrowserDeps;
  readonly page: Playwright.Page;
  readonly waitUntil: "load" | "domcontentloaded" | "networkidle";
}) {
  const redir =
    params.deps.state.guardTracker?.consumeRedirectedNavigation() ?? Option.none<string>();
  if (Option.isSome(redir)) {
    yield* gotoAndAssertUrl({
      deps: params.deps,
      page: params.page,
      url: redir.value,
      waitUntil: params.waitUntil,
    });
    return;
  }
  yield* assertPageUrlAllowed({ deps: params.deps, page: params.page });
});

/** @stability unstable */
export const captureScreenshotBytes = Effect.fnUntraced(function* (params: {
  readonly page: Playwright.Page;
  readonly locator?: Playwright.Locator | undefined;
  readonly fullPage: boolean;
  readonly includeBlock: boolean;
  readonly savePath?: string | undefined;
  readonly deps: BrowserDeps;
}): Effect.fn.Return<
  { readonly bytes: Uint8Array | undefined; readonly savedPath: string | undefined },
  BrowserError
> {
  if (!params.includeBlock && params.savePath === undefined) {
    return { bytes: undefined, savedPath: undefined };
  }
  const locator = params.locator;
  const rawBuffer = yield* Effect.tryPromise({
    try: () =>
      locator === undefined
        ? params.page.screenshot({
            type: "png",
            fullPage: params.fullPage,
            timeout: DEFAULT_ACTION_TIMEOUT_MS,
          })
        : locator.screenshot({ type: "png", timeout: DEFAULT_ACTION_TIMEOUT_MS }),
    catch: (error) =>
      BrowserError.make({ message: `Screenshot failed: ${formatUnknownError(error)}` }),
  });
  const pngBytes = new Uint8Array(rawBuffer);
  const savedPath =
    params.savePath === undefined
      ? undefined
      : yield* saveEvidenceBytesAtPath({
          fs: params.deps.fs,
          pathService: params.deps.pathService,
          guard: params.deps.guard,
          targetPath: params.savePath,
          bytes: pngBytes,
        }).pipe(Effect.mapError((error) => BrowserError.make({ message: error.message })));

  return { bytes: params.includeBlock ? pngBytes : undefined, savedPath };
});

/** @stability unstable */
export const readAriaYaml = (params: {
  readonly page: Playwright.Page;
  readonly locator?: Playwright.Locator | undefined;
  readonly depth?: number | undefined;
  readonly deps: BrowserDeps;
}): Effect.Effect<string, BrowserError> =>
  Effect.tryPromise({
    try: () => {
      const options = {
        mode: "ai" as const,
        ...(params.depth === undefined ? {} : { depth: params.depth }),
      };
      const locator = params.locator;
      return locator === undefined
        ? params.page.ariaSnapshot(options)
        : locator.ariaSnapshot(options);
    },
    catch: (error) =>
      BrowserError.make({ message: `ARIA snapshot failed: ${formatUnknownError(error)}` }),
  }).pipe(
    Effect.flatMap((yaml) =>
      capAriaSnapshotText({
        fs: params.deps.fs,
        pathService: params.deps.pathService,
        rootRealPath: params.deps.guard.rootRealPath,
        yaml: yaml.length === 0 ? "(empty accessibility tree)" : yaml,
      }),
    ),
  );

export const resolveSnapshotTarget = (params: {
  readonly page: Playwright.Page;
  readonly input: BrowserSnapshotInput;
}) =>
  Effect.gen(function* () {
    const { page, input } = params;
    const hasTarget = input.ref !== undefined || input.selector !== undefined;
    const locator = hasTarget
      ? yield* resolveTargetLocator({
          page,
          ref: input.ref,
          selector: input.selector,
          actionName: "browser_snapshot",
        })
      : undefined;
    const targetLabel =
      input.ref === undefined
        ? input.selector === undefined
          ? "page"
          : `selector=${input.selector}`
        : `ref=${input.ref}`;
    return { locator, targetLabel, fullPage: locator === undefined && (input.fullPage ?? false) };
  });

export const summarizeTabs = (
  state: BrowserRuntimeState,
): Effect.Effect<ReadonlyArray<TabSummary>> =>
  Effect.forEach(
    state.tabs,
    (tab) =>
      Effect.tryPromise({
        try: () => tab.page.title(),
        catch: () => BrowserError.make({ message: "title failed" }),
      }).pipe(
        Effect.orElseSucceed(() => ""),
        Effect.map((title) => ({
          index: tab.index,
          url: tab.page.url(),
          title,
          active: tab.index === state.activeTabIndex,
        })),
      ),
    { concurrency: 4 },
  );
