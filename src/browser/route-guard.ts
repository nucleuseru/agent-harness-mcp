import { Effect, Option, Predicate, String as Str } from "effect";
import type * as Playwright from "playwright-core";

import type { ResolvedHarnessConfig } from "../workspace/config";
import type { WorkspaceGuard } from "../workspace/confinement";
import { BrowserError } from "./errors";
import {
  type BlockedSubresourceEvent,
  type BrowserGuardTracker,
  checkBrowserUrlString,
  isMainFrameNavigation,
  parseBrowserUrlOption,
  tryRequestPage,
} from "./guard";

export type { BlockedSubresourceEvent, BrowserGuardTracker };

const MAX_REDIRECT_HOPS = 10;
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

const isHttpUrl = (rawUrl: string): boolean => {
  const lower = Str.toLowerCase(rawUrl);
  return Str.startsWith("http://")(lower) || Str.startsWith("https://")(lower);
};

const resolveRedirectTarget = (locationHeader: string, baseUrl: string): Option.Option<string> =>
  parseBrowserUrlOption(
    (() => {
      try {
        return new URL(locationHeader, baseUrl).href;
      } catch {
        return "";
      }
    })(),
  ).pipe(Option.map((parsed) => parsed.href));

interface HopFetchDeps {
  readonly context: Playwright.BrowserContext;
  readonly route: Playwright.Route;
  readonly config: ResolvedHarnessConfig;
  readonly guard: WorkspaceGuard["Service"];
  readonly isSubresource: boolean;
}

const routeAction = (label: string, run: () => Promise<unknown>): Effect.Effect<void> =>
  Effect.tryPromise({
    try: run,
    catch: () => BrowserError.make({ message: `${label} failed` }),
  }).pipe(Effect.ignore);

const disposeResponse = (response: Playwright.APIResponse): Effect.Effect<void> =>
  routeAction("dispose", () => response.dispose());

type HopStep =
  | { readonly kind: "next"; readonly response: Playwright.APIResponse; readonly url: string }
  | { readonly kind: "blocked"; readonly url: string; readonly reason: string };

const followRedirectHop = Effect.fnUntraced(function* (params: {
  readonly deps: HopFetchDeps;
  readonly current: Playwright.APIResponse;
  readonly currentUrl: string;
  readonly location: string;
  readonly status: number;
}): Effect.fn.Return<HopStep> {
  const nextUrlOpt = resolveRedirectTarget(params.location, params.currentUrl);
  if (Option.isNone(nextUrlOpt)) {
    yield* disposeResponse(params.current);
    return {
      kind: "blocked",
      url: params.location,
      reason: `Blocked invalid redirect location '${params.location}'`,
    };
  }
  const nextUrl = nextUrlOpt.value;
  const rejection = yield* checkBrowserUrlString({
    rawUrl: nextUrl,
    config: params.deps.config,
    guard: params.deps.guard,
    isSubresource: params.deps.isSubresource,
  });
  if (Option.isSome(rejection)) {
    yield* disposeResponse(params.current);
    return { kind: "blocked", url: nextUrl, reason: rejection.value };
  }
  const method =
    params.status === 307 || params.status === 308 ? params.deps.route.request().method() : "GET";
  yield* disposeResponse(params.current);
  const nextResp = yield* Effect.tryPromise({
    try: () => params.deps.context.request.fetch(nextUrl, { maxRedirects: 0, method }),
    catch: () => BrowserError.make({ message: `Redirect fetch failed for '${nextUrl}'` }),
  }).pipe(Effect.option);
  return Option.isNone(nextResp)
    ? { kind: "blocked", url: nextUrl, reason: `Failed following redirect to '${nextUrl}'` }
    : { kind: "next", response: nextResp.value, url: nextUrl };
});

const resolveSafeRedirectChain = Effect.fnUntraced(function* (
  deps: HopFetchDeps,
  initialResponse: Playwright.APIResponse,
): Effect.fn.Return<
  | {
      readonly kind: "ok";
      readonly response: Playwright.APIResponse;
      readonly finalUrl: string;
      readonly redirected: boolean;
    }
  | { readonly kind: "blocked"; readonly url: string; readonly reason: string }
> {
  let current = initialResponse;
  let currentUrl = deps.route.request().url();

  for (let hop = 0; hop < MAX_REDIRECT_HOPS; hop += 1) {
    const status = current.status();
    const location = current.headers()["location"];
    if (!REDIRECT_STATUSES.has(status) || location === undefined) {
      return { kind: "ok", response: current, finalUrl: currentUrl, redirected: hop > 0 };
    }
    const step = yield* followRedirectHop({ deps, current, currentUrl, location, status });
    if (step.kind === "blocked") {
      return step;
    }
    current = step.response;
    currentUrl = step.url;
  }
  yield* disposeResponse(current);
  return {
    kind: "blocked",
    url: currentUrl,
    reason: `Exceeded maximum redirects (${MAX_REDIRECT_HOPS})`,
  };
});

const fulfillOrContinueHttp = Effect.fnUntraced(function* (
  deps: HopFetchDeps & {
    readonly onBlocked: (url: string, reason: string) => Effect.Effect<void>;
    readonly onMainRedirect: (finalUrl: string) => void;
  },
): Effect.fn.Return<void> {
  const initialOpt = yield* Effect.tryPromise({
    try: () => deps.route.fetch({ maxRedirects: 0 }),
    catch: () => BrowserError.make({ message: "route.fetch failed" }),
  }).pipe(Effect.option);
  if (Option.isNone(initialOpt)) {
    yield* routeAction("route.continue", () => deps.route.continue());
    return;
  }
  const outcome = yield* resolveSafeRedirectChain(deps, initialOpt.value);
  if (outcome.kind === "blocked") {
    yield* deps.onBlocked(outcome.url, outcome.reason);
    return;
  }
  if (outcome.redirected && isMainFrameNavigation(deps.route.request())) {
    deps.onMainRedirect(outcome.finalUrl);
    yield* disposeResponse(outcome.response);
    yield* routeAction("route.fulfill", () =>
      deps.route.fulfill({ status: 200, contentType: "text/html", body: "" }),
    );
    return;
  }
  yield* routeAction("route.fulfill", () => deps.route.fulfill({ response: outcome.response }));
  yield* disposeResponse(outcome.response);
});

const abortBlockedRoute = (params: {
  readonly route: Playwright.Route;
  readonly request: Playwright.Request;
  readonly blockedUrl: string;
  readonly reason: string;
  readonly state: RouteGuardState;
}): Effect.Effect<void> => {
  const isMain = isMainFrameNavigation(params.request);
  if (isMain) {
    params.state.blockedMain = params.reason;
  } else if (Predicate.isString(params.blockedUrl)) {
    params.state.subCallback?.({
      url: params.blockedUrl,
      reason: params.reason,
      page: tryRequestPage(params.request),
    });
  }
  return routeAction("route.abort", () =>
    params.route.abort(isMain ? "aborted" : "blockedbyclient"),
  );
};

interface RouteGuardState {
  blockedMain: string | undefined;
  redirectedMain: string | undefined;
  subCallback: ((event: BlockedSubresourceEvent) => void) | undefined;
}

const takeGuardFlag = (
  state: RouteGuardState,
  key: "blockedMain" | "redirectedMain",
): Option.Option<string> => {
  const value = state[key];
  state[key] = undefined;
  return value === undefined ? Option.none() : Option.some(value);
};

type InterceptRouteParams = Omit<HopFetchDeps, "isSubresource"> & {
  readonly state: RouteGuardState;
};

const handleInterceptedRoute = (params: InterceptRouteParams): Effect.Effect<void> =>
  Effect.gen(function* () {
    const request = params.route.request();
    const rawUrl = request.url();
    const isSubresource = !request.isNavigationRequest();
    const onBlocked = (blockedUrl: string, reason: string) =>
      abortBlockedRoute({ route: params.route, request, blockedUrl, reason, state: params.state });

    const rejection = yield* checkBrowserUrlString({
      rawUrl,
      config: params.config,
      guard: params.guard,
      isSubresource,
    });
    if (Option.isSome(rejection)) {
      yield* onBlocked(rawUrl, rejection.value);
      return;
    }
    if (!isHttpUrl(rawUrl) || request.resourceType() === "eventsource") {
      yield* routeAction("route.continue", () => params.route.continue());
      return;
    }
    yield* fulfillOrContinueHttp({
      context: params.context,
      route: params.route,
      config: params.config,
      guard: params.guard,
      isSubresource,
      onBlocked,
      onMainRedirect: (finalUrl) => {
        params.state.redirectedMain = finalUrl;
      },
    });
  });

/**
 * Installs a Playwright context-wide route interceptor enforcing host, file, and redirect SSRF rules.
 *
 * @stability unstable
 */
export const installBrowserRouteGuard = Effect.fn("Browser.installRouteGuard")(function* (params: {
  readonly context: Playwright.BrowserContext;
  readonly config: ResolvedHarnessConfig;
  readonly guard: WorkspaceGuard["Service"];
  readonly onBlockedSubresource?: ((event: BlockedSubresourceEvent) => void) | undefined;
}): Effect.fn.Return<BrowserGuardTracker, BrowserError> {
  const ctx = yield* Effect.context<never>();
  const runPromise = Effect.runPromiseWith(ctx);
  const state: RouteGuardState = {
    blockedMain: undefined,
    redirectedMain: undefined,
    subCallback: params.onBlockedSubresource,
  };

  yield* Effect.tryPromise({
    try: () =>
      params.context.route("**/*", (route) =>
        runPromise(
          handleInterceptedRoute({
            context: params.context,
            route,
            config: params.config,
            guard: params.guard,
            state,
          }),
        ),
      ),
    catch: (error) =>
      BrowserError.make({
        message: `Failed to install browser SSRF route guard: ${String(error)}`,
      }),
  });

  return {
    consumeBlockedNavigation: () => takeGuardFlag(state, "blockedMain"),
    consumeRedirectedNavigation: () => takeGuardFlag(state, "redirectedMain"),
    noteBlockedSubresource: (callback) => {
      state.subCallback = callback;
    },
  };
});
