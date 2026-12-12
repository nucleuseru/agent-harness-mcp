import { Array as Arr, Effect, type FileSystem, Option, type Path } from "effect";
import type * as Playwright from "playwright-core";

import { formatUnknownError } from "../shared/errors";
import type { ResolvedHarnessConfig } from "../workspace/config";
import type { WorkspaceGuard } from "../workspace/confinement";
import { loadPlaywrightCore, resolveChromiumExecutablePath } from "./chromium";
import { BrowserError, type BrowserOpenInput, DEFAULT_VIEWPORT, MAX_TABS } from "./errors";
import {
  type BlockedSubresourceEvent,
  type BrowserGuardTracker,
  installBrowserRouteGuard,
} from "./route-guard";
import { PageTelemetry } from "./telemetry";

export interface TabRecord {
  readonly index: number;
  readonly page: Playwright.Page;
  readonly telemetry: PageTelemetry;
  lastAriaSnapshot: string | undefined;
}

export interface BrowserRuntimeState {
  browser: Playwright.Browser | undefined;
  context: Playwright.BrowserContext | undefined;
  guardTracker: BrowserGuardTracker | undefined;
  tabs: Array<TabRecord>;
  nextTabIndex: number;
  activeTabIndex: number;
}

/** @stability unstable */
export interface BrowserDeps {
  readonly state: BrowserRuntimeState;
  readonly fs: FileSystem.FileSystem;
  readonly pathService: Path.Path;
  readonly config: ResolvedHarnessConfig;
  readonly guard: WorkspaceGuard["Service"];
}

const registerTabRecord = (state: BrowserRuntimeState, page: Playwright.Page): TabRecord => {
  const existing = Arr.findFirst(state.tabs, (tab) => tab.page === page);
  if (Option.isSome(existing)) {
    return existing.value;
  }
  const idx = state.nextTabIndex;
  state.nextTabIndex += 1;
  const telemetry = new PageTelemetry();
  telemetry.attach(page);
  const created: TabRecord = { index: idx, page, telemetry, lastAriaSnapshot: undefined };
  state.tabs.push(created);
  state.activeTabIndex = idx;
  return created;
};

const routeSubresourceToTelemetry = (
  state: BrowserRuntimeState,
  event: BlockedSubresourceEvent,
): void => {
  const target =
    event.page === undefined
      ? Arr.findFirst(state.tabs, (tab) => tab.index === state.activeTabIndex)
      : Arr.findFirst(state.tabs, (tab) => tab.page === event.page);
  Option.match(target, {
    onNone: () => {},
    onSome: (tab) => {
      tab.telemetry.recordBlockedSubresource(event.url, event.reason);
    },
  });
};

const ignoreClose = (resource: { close: () => Promise<void> } | undefined): Effect.Effect<void> =>
  resource === undefined
    ? Effect.void
    : Effect.tryPromise({
        try: () => resource.close(),
        catch: () => BrowserError.make({ message: "close failed" }),
      }).pipe(Effect.ignore);

export const closeBrowserRuntime = (state: BrowserRuntimeState): Effect.Effect<void> =>
  Effect.gen(function* () {
    const context = state.context;
    const browser = state.browser;
    state.tabs = [];
    state.context = undefined;
    state.browser = undefined;
    state.guardTracker = undefined;
    yield* ignoreClose(context);
    yield* ignoreClose(browser);
  });

const launchGuardedContext = Effect.fnUntraced(function* (deps: BrowserDeps) {
  const playwright = yield* loadPlaywrightCore;
  const executablePath = yield* resolveChromiumExecutablePath({
    fs: deps.fs,
    pathService: deps.pathService,
    playwright,
  });
  const browser = yield* Effect.tryPromise({
    try: () => playwright.chromium.launch({ executablePath, headless: true }),
    catch: (error) =>
      BrowserError.make({
        message: `Failed to launch Chromium (${executablePath}): ${formatUnknownError(error)}`,
      }),
  });
  const context = yield* Effect.tryPromise({
    try: () => browser.newContext({ viewport: { ...DEFAULT_VIEWPORT } }),
    catch: (error) =>
      BrowserError.make({
        message: `Failed to create browser context: ${formatUnknownError(error)}`,
      }),
  }).pipe(Effect.tapError(() => ignoreClose(browser)));

  const tracker = yield* installBrowserRouteGuard({
    context,
    config: deps.config,
    guard: deps.guard,
    onBlockedSubresource: (event) => {
      routeSubresourceToTelemetry(deps.state, event);
    },
  }).pipe(Effect.tapError(() => Effect.andThen(ignoreClose(context), ignoreClose(browser))));

  return { browser, context, tracker };
});

/** @stability unstable */
export const ensureBrowserContext = Effect.fn("Browser.ensureContext")(function* (
  deps: BrowserDeps,
): Effect.fn.Return<Playwright.BrowserContext, BrowserError> {
  if (deps.state.context !== undefined) {
    return deps.state.context;
  }
  const { browser, context, tracker } = yield* launchGuardedContext(deps);
  context.on("page", (newPage) => {
    registerTabRecord(deps.state, newPage);
  });
  deps.state.browser = browser;
  deps.state.context = context;
  deps.state.guardTracker = tracker;
  return context;
});

export const pruneClosedTabs = (state: BrowserRuntimeState): void => {
  state.tabs = Arr.filter(state.tabs, (tab) => !tab.page.isClosed());
  if (state.tabs.length === 0) {
    return;
  }
  if (!Arr.some(state.tabs, (tab) => tab.index === state.activeTabIndex)) {
    const last = state.tabs.at(-1);
    if (last !== undefined) {
      state.activeTabIndex = last.index;
    }
  }
};

export const getTabRecord = (params: {
  readonly state: BrowserRuntimeState;
  readonly tabIndex?: number | undefined;
}): Effect.Effect<TabRecord, BrowserError> => {
  const { state, tabIndex } = params;
  pruneClosedTabs(state);
  if (state.tabs.length === 0) {
    return Effect.fail(
      BrowserError.make({ message: "No browser tab is open; call browser_open first" }),
    );
  }
  const desired = tabIndex ?? state.activeTabIndex;
  const found = Arr.findFirst(state.tabs, (tab) => tab.index === desired);
  return Option.match(found, {
    onNone: () =>
      Effect.fail(
        BrowserError.make({
          message: `Browser tab ${desired} not found (open tabs: ${Arr.join(
            Arr.map(state.tabs, (t) => String(t.index)),
            ", ",
          )})`,
        }),
      ),
    onSome: (tab) => {
      state.activeTabIndex = tab.index;
      return Effect.succeed(tab);
    },
  });
};

/** @stability unstable */
export const closeTabRecord = (params: {
  readonly deps: BrowserDeps;
  readonly tabIndex?: number | undefined;
}): Effect.Effect<{ readonly closedIndex: number }, BrowserError> =>
  Effect.gen(function* () {
    const target = yield* getTabRecord({ state: params.deps.state, tabIndex: params.tabIndex });
    yield* ignoreClose(target.page);
    pruneClosedTabs(params.deps.state);
    return { closedIndex: target.index };
  });

/** @stability unstable */
export const acquireTargetTabForOpen = Effect.fnUntraced(function* (
  deps: BrowserDeps,
  context: Playwright.BrowserContext,
  input: BrowserOpenInput,
): Effect.fn.Return<TabRecord, BrowserError> {
  pruneClosedTabs(deps.state);
  if (input.tabIndex !== undefined && input.newTab !== true) {
    return yield* getTabRecord({ state: deps.state, tabIndex: input.tabIndex });
  }
  if (deps.state.tabs.length > 0 && input.newTab !== true) {
    return yield* getTabRecord({ state: deps.state, tabIndex: deps.state.activeTabIndex });
  }
  if (deps.state.tabs.length >= MAX_TABS) {
    return yield* BrowserError.make({
      message: `Maximum open browser tabs (${MAX_TABS}) reached; close a tab before opening another`,
    });
  }
  const page = yield* Effect.tryPromise({
    try: () => context.newPage(),
    catch: (error) =>
      BrowserError.make({ message: `Failed to open browser tab: ${formatUnknownError(error)}` }),
  });
  return registerTabRecord(deps.state, page);
});
