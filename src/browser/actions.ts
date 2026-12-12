import { Array as Arr, Duration, Effect, Number as Num, Schema, String as Str } from "effect";
import type * as Playwright from "playwright-core";

import { formatUnknownError } from "../shared/errors";
import {
  type BrowserActionStep,
  BrowserError,
  DEFAULT_ACTION_TIMEOUT_MS,
  normalizeAriaRef,
} from "./errors";
import type { PageTelemetry } from "./telemetry";

const MAX_EVAL_OUTPUT_CHARS = 4_000;
const MAX_WAIT_MS = 30_000;
const UnknownToJsonString = Schema.fromJsonString(Schema.Unknown);

export interface ActionExecutionContext {
  readonly activeTabIndex: number;
  readonly getPage: (
    tabIndex?: number,
  ) => Effect.Effect<
    { readonly index: number; readonly page: Playwright.Page; readonly telemetry: PageTelemetry },
    BrowserError
  >;
  readonly closeTab: (
    tabIndex?: number,
  ) => Effect.Effect<{ readonly closedIndex: number }, BrowserError>;
}

/** Resolves a Playwright locator from either an AI ARIA `ref` or CSS `selector`. */
export const resolveTargetLocator = (params: {
  readonly page: Playwright.Page;
  readonly ref?: string | undefined;
  readonly selector?: string | undefined;
  readonly actionName: string;
}): Effect.Effect<Playwright.Locator, BrowserError> => {
  const { page, ref, selector, actionName } = params;
  if (ref !== undefined && selector !== undefined) {
    return Effect.fail(
      BrowserError.make({
        message: `${actionName}: specify either 'ref' or 'selector', not both`,
      }),
    );
  }
  if (ref !== undefined && Str.trim(ref).length > 0) {
    return Effect.succeed(page.getByRef(normalizeAriaRef(ref)));
  }
  if (selector !== undefined && Str.trim(selector).length > 0) {
    return Effect.succeed(page.locator(selector));
  }
  return Effect.fail(
    BrowserError.make({
      message: `${actionName} requires either 'ref' (e.g. 'e2') or 'selector'`,
    }),
  );
};

const runPlaywrightAction = <A>(
  label: string,
  fn: () => Promise<A>,
): Effect.Effect<A, BrowserError> =>
  Effect.tryPromise({
    try: fn,
    catch: (error) =>
      BrowserError.make({ message: `${label} failed: ${formatUnknownError(error)}` }),
  });

const formatEvaluateValue = (value: unknown): Effect.Effect<string> =>
  Effect.gen(function* () {
    if (value === undefined) {
      return "undefined";
    }
    const serialized =
      typeof value === "string"
        ? value
        : yield* Schema.encodeUnknownEffect(UnknownToJsonString)(value).pipe(
            Effect.orElseSucceed(() => String(value)),
          );
    return serialized.length > MAX_EVAL_OUTPUT_CHARS
      ? `${Str.slice(0, MAX_EVAL_OUTPUT_CHARS)(serialized)}...[truncated]`
      : serialized;
  });

const buildBrowserEvalExpression = (raw: string): string => {
  const trimmed = Str.trim(raw);
  const isFn =
    Str.startsWith("function")(trimmed) ||
    Str.startsWith("(")(trimmed) ||
    Str.startsWith("async ")(trimmed);
  return isFn ? `(${trimmed})()` : trimmed;
};

const runEvaluateStep = (
  page: Playwright.Page,
  step: BrowserActionStep,
): Effect.Effect<string, BrowserError> =>
  Effect.gen(function* () {
    const script = step.script;
    if (script === undefined || Str.trim(script).length === 0) {
      return yield* BrowserError.make({ message: "evaluate step requires non-empty 'script'" });
    }
    const expression = buildBrowserEvalExpression(script);
    const result = yield* runPlaywrightAction("evaluate", () => page.evaluate(expression));
    const formatted = yield* formatEvaluateValue(result);
    return `evaluate -> (untrusted) ${formatted}`;
  });

const runClickOrHoverStep = (
  locator: Playwright.Locator,
  label: string,
  step: BrowserActionStep,
  timeout: number,
): Effect.Effect<string, BrowserError> => {
  if (step.type === "click") {
    const options = {
      timeout,
      ...(step.button === undefined ? {} : { button: step.button }),
      ...(step.clickCount === undefined ? {} : { clickCount: step.clickCount }),
    };
    return runPlaywrightAction(`click(${label})`, () => locator.click(options)).pipe(
      Effect.as(`click(${label})`),
    );
  }
  return runPlaywrightAction(`hover(${label})`, () => locator.hover({ timeout })).pipe(
    Effect.as(`hover(${label})`),
  );
};

const runFormOrWaitStep = (
  locator: Playwright.Locator,
  label: string,
  step: BrowserActionStep,
  timeout: number,
): Effect.Effect<string, BrowserError> =>
  Effect.gen(function* () {
    if (step.type === "fill") {
      if (step.value === undefined) {
        return yield* BrowserError.make({ message: "fill step requires 'value'" });
      }
      const value = step.value;
      yield* runPlaywrightAction(`fill(${label})`, () => locator.fill(value, { timeout }));
      return `fill(${label}, ${value.length} chars)`;
    }
    if (step.type === "select") {
      const options = step.values ?? (step.value === undefined ? undefined : [step.value]);
      if (options === undefined || options.length === 0) {
        return yield* BrowserError.make({ message: "select step requires 'value' or 'values'" });
      }
      const selected = yield* runPlaywrightAction(`select(${label})`, () =>
        locator.selectOption([...options], { timeout }),
      );
      return `select(${label}, [${Arr.join(selected, ", ")}])`;
    }
    const waitOptions = { timeout, ...(step.state === undefined ? {} : { state: step.state }) };
    yield* runPlaywrightAction(`waitForSelector(${label})`, () => locator.waitFor(waitOptions));
    return `waitForSelector(${label}, state=${step.state ?? "visible"})`;
  });

const runLocatorStep = (
  page: Playwright.Page,
  step: BrowserActionStep,
  timeout: number,
): Effect.Effect<string, BrowserError> =>
  Effect.gen(function* () {
    const locator = yield* resolveTargetLocator({
      page,
      ref: step.ref,
      selector: step.selector,
      actionName: step.type,
    });
    const label =
      step.ref === undefined ? `selector=${step.selector}` : `ref=${normalizeAriaRef(step.ref)}`;
    return step.type === "click" || step.type === "hover"
      ? yield* runClickOrHoverStep(locator, label, step, timeout)
      : yield* runFormOrWaitStep(locator, label, step, timeout);
  });

const runKeyboardOrTimingStep = (
  page: Playwright.Page,
  telemetry: PageTelemetry,
  step: BrowserActionStep,
  timeout: number,
): Effect.Effect<string, BrowserError> =>
  Effect.gen(function* () {
    if (step.type === "press") {
      if (step.key === undefined || Str.trim(step.key).length === 0) {
        return yield* BrowserError.make({ message: "press step requires 'key'" });
      }
      const key = step.key;
      if (step.ref !== undefined || step.selector !== undefined) {
        const locator = yield* resolveTargetLocator({
          page,
          ref: step.ref,
          selector: step.selector,
          actionName: "press",
        });
        yield* runPlaywrightAction(`press(${key})`, () => locator.press(key, { timeout }));
        return `press(${key})`;
      }
      yield* runPlaywrightAction(`keyboard.press(${key})`, () => page.keyboard.press(key));
      return `press(${key})`;
    }
    if (step.type === "waitMs") {
      const ms = Num.clamp(Math.floor(step.ms ?? 250), { minimum: 0, maximum: MAX_WAIT_MS });
      yield* Effect.sleep(Duration.millis(ms));
      return `waitMs(${ms})`;
    }
    const accept = step.accept ?? true;
    telemetry.armDialog({ accept, promptText: step.promptText });
    return `handleDialog(${accept ? "accept" : "dismiss"})`;
  });

/** Executes a single browser action step against the active or targeted tab. */
export const executeBrowserActionStep = Effect.fn("Browser.executeStep")(function* (
  ctx: ActionExecutionContext,
  step: BrowserActionStep,
  defaultTabIndex?: number,
): Effect.fn.Return<string, BrowserError> {
  if (step.type === "close") {
    const { closedIndex } = yield* ctx.closeTab(step.tabIndex ?? defaultTabIndex);
    return `close(tab=${closedIndex})`;
  }
  const target = yield* ctx.getPage(step.tabIndex ?? defaultTabIndex);
  const timeout = step.timeoutMs ?? DEFAULT_ACTION_TIMEOUT_MS;

  if (step.type === "evaluate") {
    return yield* runEvaluateStep(target.page, step);
  }
  if (step.type === "press" || step.type === "waitMs" || step.type === "handleDialog") {
    return yield* runKeyboardOrTimingStep(target.page, target.telemetry, step, timeout);
  }
  return yield* runLocatorStep(target.page, step, timeout);
});
