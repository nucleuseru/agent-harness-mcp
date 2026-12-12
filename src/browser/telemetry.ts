import { Array as Arr, Effect, String as Str } from "effect";
import type * as Playwright from "playwright-core";

const MAX_BUFFER_EVENTS = 200;

export interface ConsoleEventEntry {
  readonly seq: number;
  readonly kind: "console" | "pageerror";
  readonly level: "error" | "warning";
  readonly text: string;
}

export interface NetworkFailureEntry {
  readonly seq: number;
  readonly method: string;
  readonly url: string;
  readonly detail: string;
}

export interface DialogEventEntry {
  readonly seq: number;
  readonly dialogType: string;
  readonly message: string;
  readonly disposition: "accepted" | "dismissed";
  readonly promptText?: string | undefined;
}

export interface ArmedDialogAction {
  readonly accept: boolean;
  readonly promptText?: string | undefined;
}

export interface TelemetrySnapshot {
  readonly consoleErrors: ReadonlyArray<ConsoleEventEntry>;
  readonly networkFailures: ReadonlyArray<NetworkFailureEntry>;
  readonly dialogs: ReadonlyArray<DialogEventEntry>;
}

const pushBounded = <T>(list: Array<T>, item: T): void => {
  if (list.length >= MAX_BUFFER_EVENTS) {
    list.shift();
  }
  list.push(item);
};

/** Tracks per-page console errors, failed network requests, and auto-handled dialogs. */
export class PageTelemetry {
  private seq = 0;
  private deltaCursor = 0;
  private consoleEvents: Array<ConsoleEventEntry> = [];
  private networkEvents: Array<NetworkFailureEntry> = [];
  private dialogEvents: Array<DialogEventEntry> = [];
  private armedDialogs: Array<ArmedDialogAction> = [];

  armDialog(action: ArmedDialogAction): void {
    this.armedDialogs.push(action);
  }

  recordBlockedSubresource(url: string, reason: string): void {
    this.seq += 1;
    pushBounded(this.networkEvents, {
      seq: this.seq,
      method: "ROUTE",
      url,
      detail: reason,
    });
  }

  private recordConsole(level: "error" | "warning", text: string): void {
    this.seq += 1;
    pushBounded(this.consoleEvents, {
      seq: this.seq,
      kind: "console",
      level,
      text,
    });
  }

  private recordPageError(error: Error): void {
    this.seq += 1;
    pushBounded(this.consoleEvents, {
      seq: this.seq,
      kind: "pageerror",
      level: "error",
      text: error.message,
    });
  }

  private recordNetworkFailure(method: string, url: string, detail: string): void {
    this.seq += 1;
    pushBounded(this.networkEvents, {
      seq: this.seq,
      method,
      url,
      detail,
    });
  }

  private handleIncomingDialog(dialog: Playwright.Dialog): Effect.Effect<void> {
    const nextAction = this.armedDialogs.shift();
    const accept = nextAction?.accept ?? false;
    const promptText = nextAction?.promptText;
    this.seq += 1;
    pushBounded(this.dialogEvents, {
      seq: this.seq,
      dialogType: dialog.type(),
      message: dialog.message(),
      disposition: accept ? "accepted" : "dismissed",
      promptText,
    });
    return Effect.tryPromise({
      try: () => (accept ? dialog.accept(promptText) : dialog.dismiss()),
      catch: () => null,
    }).pipe(Effect.ignore);
  }

  /** Attaches all Playwright telemetry listeners to a page instance. */
  attach(page: Playwright.Page): void {
    page.on("console", (msg) => {
      const msgType = msg.type();
      if (msgType === "error" || msgType === "warning") {
        this.recordConsole(msgType, msg.text());
      }
    });
    page.on("pageerror", (error) => {
      this.recordPageError(error);
    });
    page.on("requestfailed", (request) => {
      const failure = request.failure();
      this.recordNetworkFailure(
        request.method(),
        request.url(),
        failure?.errorText ?? "requestfailed",
      );
    });
    page.on("response", (response) => {
      if (response.status() >= 400) {
        const statusText = Str.trim(response.statusText());
        const detail =
          statusText.length > 0
            ? `HTTP ${response.status()} ${statusText}`
            : `HTTP ${response.status()}`;
        this.recordNetworkFailure(response.request().method(), response.url(), detail);
      }
    });
    page.on("dialog", (dialog) => {
      void Effect.runPromise(this.handleIncomingDialog(dialog));
    });
  }

  /** Advances the delta cursor to current sequence without discarding retained logs. */
  advanceDeltaCursor(): void {
    this.deltaCursor = this.seq;
  }

  /** Returns only events recorded after the previous delta cursor, then advances it. */
  drainDelta(): TelemetrySnapshot {
    const since = this.deltaCursor;
    this.deltaCursor = this.seq;
    return {
      consoleErrors: Arr.filter(this.consoleEvents, (ev) => ev.seq > since),
      networkFailures: Arr.filter(this.networkEvents, (ev) => ev.seq > since),
      dialogs: Arr.filter(this.dialogEvents, (ev) => ev.seq > since),
    };
  }

  /** Reads full retained buffered diagnostics, optionally clearing logs afterwards. */
  readBuffer(clearLogs: boolean): TelemetrySnapshot {
    const snapshot: TelemetrySnapshot = {
      consoleErrors: [...this.consoleEvents],
      networkFailures: [...this.networkEvents],
      dialogs: [...this.dialogEvents],
    };
    if (clearLogs) {
      this.consoleEvents = [];
      this.networkEvents = [];
      this.dialogEvents = [];
    }
    this.deltaCursor = this.seq;
    return snapshot;
  }
}
