import { Context, Effect, FileSystem, Layer, Option, Path, Semaphore } from "effect";

import { formatUnknownError } from "../shared/errors";
import { DEFAULT_RESOLVED_CONFIG, WorkspaceConfig } from "../workspace/config";
import { WorkspaceGuard } from "../workspace/confinement";
import { executeBrowserActionStep } from "./actions";
import {
  type BrowserActInput,
  type BrowserCaptureResult,
  BrowserError,
  type BrowserOpenInput,
  type BrowserSnapshotInput,
  DEFAULT_VIEWPORT,
} from "./errors";
import { computeAriaDiff, formatActReport, formatOpenReport, formatSnapshotReport } from "./format";
import { assertAllowedBrowserUrl, buildBrowserTargetUrl } from "./guard";
import {
  captureScreenshotBytes,
  gotoAndAssertUrl,
  readAriaYaml,
  resolveSnapshotTarget,
  summarizeTabs,
  syncAndVerifyPageUrl,
} from "./inspect";
import {
  acquireTargetTabForOpen,
  type BrowserDeps,
  type BrowserRuntimeState,
  closeBrowserRuntime,
  closeTabRecord,
  ensureBrowserContext,
  getTabRecord,
  pruneClosedTabs,
} from "./session";

export { BrowserError };

export interface BrowserManagerService {
  readonly open: (input: BrowserOpenInput) => Effect.Effect<BrowserCaptureResult, BrowserError>;
  readonly act: (input: BrowserActInput) => Effect.Effect<BrowserCaptureResult, BrowserError>;
  readonly snapshot: (
    input: BrowserSnapshotInput,
  ) => Effect.Effect<BrowserCaptureResult, BrowserError>;
}

const navigateAndInspectOpen = Effect.fnUntraced(function* (
  deps: BrowserDeps,
  input: BrowserOpenInput,
  targetUrl: URL,
) {
  const context = yield* ensureBrowserContext(deps);
  const tab = yield* acquireTargetTabForOpen(deps, context, input);
  deps.state.guardTracker?.consumeBlockedNavigation();
  deps.state.guardTracker?.consumeRedirectedNavigation();

  const viewport = input.viewport ?? DEFAULT_VIEWPORT;
  yield* Effect.tryPromise({
    try: () => tab.page.setViewportSize({ width: viewport.width, height: viewport.height }),
    catch: (error) =>
      BrowserError.make({ message: `Failed setting viewport: ${formatUnknownError(error)}` }),
  });
  const waitUntil = input.waitUntil ?? "load";
  yield* gotoAndAssertUrl({ deps, page: tab.page, url: targetUrl.href, waitUntil });
  const redir = deps.state.guardTracker?.consumeRedirectedNavigation() ?? Option.none<string>();
  if (Option.isSome(redir)) {
    yield* gotoAndAssertUrl({ deps, page: tab.page, url: redir.value, waitUntil });
  }
  return { tab, viewport };
});

const captureTabTitle = (page: { title: () => Promise<string> }) =>
  Effect.tryPromise({
    try: () => page.title(),
    catch: () => BrowserError.make({ message: "title failed" }),
  }).pipe(Effect.orElseSucceed(() => ""));

const handleBrowserOpen = Effect.fn("BrowserManager.open")(function* (
  deps: BrowserDeps,
  input: BrowserOpenInput,
): Effect.fn.Return<BrowserCaptureResult, BrowserError> {
  const targetUrl = yield* buildBrowserTargetUrl(input);
  yield* assertAllowedBrowserUrl({ parsedUrl: targetUrl, config: deps.config, guard: deps.guard });
  const { tab, viewport } = yield* navigateAndInspectOpen(deps, input, targetUrl);

  const [title, ariaYaml, shot] = yield* Effect.all(
    [
      captureTabTitle(tab.page),
      readAriaYaml({ page: tab.page, depth: input.depth, deps }),
      captureScreenshotBytes({
        page: tab.page,
        fullPage: false,
        includeBlock: input.screenshot ?? true,
        savePath: input.saveScreenshotPath,
        deps,
      }),
    ],
    { concurrency: "unbounded" },
  );
  tab.lastAriaSnapshot = ariaYaml;
  const telemetry = tab.telemetry.drainDelta();
  return {
    text: formatOpenReport({
      title,
      finalUrl: tab.page.url(),
      tabIndex: tab.index,
      tabCount: deps.state.tabs.length,
      viewport,
      telemetry,
      ariaYaml,
      savedArtifactPath: shot.savedPath,
    }),
    screenshot: shot.bytes,
  };
});

const inspectAfterAct = Effect.fnUntraced(function* (
  deps: BrowserDeps,
  input: BrowserActInput,
  actionLogs: ReadonlyArray<string>,
): Effect.fn.Return<BrowserCaptureResult, BrowserError> {
  pruneClosedTabs(deps.state);
  if (deps.state.tabs.length === 0) {
    return {
      text: formatActReport({
        actionLogs,
        activeTabIndex: -1,
        finalUrl: "(none)",
        tabs: [],
        telemetry: { consoleErrors: [], networkFailures: [], dialogs: [] },
      }),
    };
  }
  const tab = yield* getTabRecord({ state: deps.state, tabIndex: input.tabIndex });
  yield* syncAndVerifyPageUrl({ deps, page: tab.page, waitUntil: "load" });
  const [tabs, nextAria, shot] = yield* Effect.all(
    [
      summarizeTabs(deps.state),
      readAriaYaml({ page: tab.page, depth: input.depth, deps }),
      captureScreenshotBytes({
        page: tab.page,
        fullPage: false,
        includeBlock: input.screenshot ?? false,
        savePath: input.saveScreenshotPath,
        deps,
      }),
    ],
    { concurrency: "unbounded" },
  );
  const ariaDiff = computeAriaDiff({ previous: tab.lastAriaSnapshot, current: nextAria });
  tab.lastAriaSnapshot = nextAria;
  return {
    text: formatActReport({
      actionLogs,
      activeTabIndex: tab.index,
      finalUrl: tab.page.url(),
      tabs,
      telemetry: tab.telemetry.drainDelta(),
      ariaDiff,
      savedArtifactPath: shot.savedPath,
    }),
    screenshot: shot.bytes,
  };
});

const handleBrowserAct = Effect.fn("BrowserManager.act")(function* (
  deps: BrowserDeps,
  input: BrowserActInput,
): Effect.fn.Return<BrowserCaptureResult, BrowserError> {
  if (input.actions.length === 0) {
    return yield* BrowserError.make({ message: "browser_act requires at least one action step" });
  }
  deps.state.guardTracker?.consumeBlockedNavigation();
  deps.state.guardTracker?.consumeRedirectedNavigation();
  const actionLogs: Array<string> = [];
  for (const step of input.actions) {
    const logLine = yield* executeBrowserActionStep(
      {
        activeTabIndex: deps.state.activeTabIndex,
        getPage: (tabIndex) => getTabRecord({ state: deps.state, tabIndex }),
        closeTab: (tabIndex) => closeTabRecord({ deps, tabIndex }),
      },
      step,
      input.tabIndex,
    );
    actionLogs.push(`- ${logLine}`);
  }
  return yield* inspectAfterAct(deps, input, actionLogs);
});

const handleBrowserSnapshot = Effect.fn("BrowserManager.snapshot")(function* (
  deps: BrowserDeps,
  input: BrowserSnapshotInput,
): Effect.fn.Return<BrowserCaptureResult, BrowserError> {
  const tab = yield* getTabRecord({ state: deps.state, tabIndex: input.tabIndex });
  yield* syncAndVerifyPageUrl({ deps, page: tab.page, waitUntil: "load" });
  const { locator, targetLabel, fullPage } = yield* resolveSnapshotTarget({
    page: tab.page,
    input,
  });
  const [title, ariaYaml, shot] = yield* Effect.all(
    [
      captureTabTitle(tab.page),
      (input.includeAria ?? true)
        ? readAriaYaml({ page: tab.page, locator, depth: input.depth, deps }).pipe(Effect.asSome)
        : Effect.succeedNone,
      captureScreenshotBytes({
        page: tab.page,
        locator,
        fullPage,
        includeBlock: input.screenshot ?? true,
        savePath: input.saveScreenshotPath,
        deps,
      }),
    ],
    { concurrency: "unbounded" },
  );
  const ariaText = Option.getOrUndefined(ariaYaml);
  if (ariaText !== undefined && locator === undefined) {
    tab.lastAriaSnapshot = ariaText;
  }
  return {
    text: formatSnapshotReport({
      title,
      finalUrl: tab.page.url(),
      tabIndex: tab.index,
      tabCount: deps.state.tabs.length,
      targetLabel,
      fullPage,
      clearedLogs: input.clearLogs ?? false,
      telemetry: tab.telemetry.readBuffer(input.clearLogs ?? false),
      ariaYaml: ariaText,
      savedArtifactPath: shot.savedPath,
    }),
    screenshot: shot.bytes,
  };
});

/**
 * Lazily manages a scoped headless Chromium context and tabs with SSRF routing
 * confinement, telemetry capture, and AI-mode ARIA snapshot/ref support.
 *
 * @stability unstable
 */
export class BrowserManager extends Context.Service<BrowserManager, BrowserManagerService>()(
  "web-agent-harness/browser/manager/BrowserManager",
) {
  /** @stability unstable */
  static readonly layer: Layer.Layer<
    BrowserManager,
    never,
    FileSystem.FileSystem | Path.Path | WorkspaceGuard
  > = Layer.effect(
    BrowserManager,
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const pathService = yield* Path.Path;
      const guard = yield* WorkspaceGuard;
      const maybeConfig = yield* Effect.serviceOption(WorkspaceConfig);
      const config = Option.getOrElse(maybeConfig, () => DEFAULT_RESOLVED_CONFIG);
      const lock = Semaphore.makeUnsafe(1);
      const state: BrowserRuntimeState = {
        browser: undefined,
        context: undefined,
        guardTracker: undefined,
        tabs: [],
        nextTabIndex: 0,
        activeTabIndex: 0,
      };
      const deps: BrowserDeps = { state, fs, pathService, config, guard };
      yield* Effect.addFinalizer(() => lock.withPermit(closeBrowserRuntime(state)));
      return BrowserManager.of({
        open: (input) => lock.withPermit(handleBrowserOpen(deps, input)),
        act: (input) => lock.withPermit(handleBrowserAct(deps, input)),
        snapshot: (input) => lock.withPermit(handleBrowserSnapshot(deps, input)),
      });
    }),
  );
}
