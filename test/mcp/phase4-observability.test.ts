import { NodeServices } from "@effect/platform-node";
import { expect, layer } from "@effect/vitest";
import {
  Array as Arr,
  Context,
  Effect,
  FileSystem,
  Layer,
  Option,
  Path,
  Result,
  Schema,
  String as Str,
} from "effect";

import { makeOtlpLayer } from "../../src/mcp/logging";
import { TaskAnchor } from "../../src/mcp/middleware/task-anchor";
import { WorkspaceConfig } from "../../src/workspace/config";
import { WorkspaceGuard } from "../../src/workspace/confinement";
import { CommandSandbox, type SandboxRuntimeModule } from "../../src/workspace/sandbox";
import { TaskStore } from "../../src/workspace/tasks";
import {
  acquireTestApp,
  callTool,
  initializeSession,
  makeConfig,
} from "../helpers/mcp-test-client";

const UnknownFromJsonString = Schema.fromJsonString(Schema.Unknown);
const utf8Encoder = new TextEncoder();

const makeSandboxEnv = (params: {
  readonly dir: string;
  readonly configJson: string;
  readonly sandboxEnabled: boolean;
}) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const pathService = yield* Path.Path;
    yield* fs.makeDirectory(pathService.join(params.dir, ".harness"), { recursive: true });
    yield* fs.writeFileString(
      pathService.join(params.dir, ".harness", "config.json"),
      params.configJson,
    );
    return Layer.mergeAll(
      WorkspaceConfig.layer(params.dir, { sandboxEnabled: params.sandboxEnabled }),
      WorkspaceGuard.layer(params.dir),
    );
  });

const testOtlpLayerInitialization = Effect.fn("Phase4Obs.otlp")(function* () {
  const emptyExit = yield* Layer.build(makeOtlpLayer({})).pipe(Effect.result);
  expect(Result.isSuccess(emptyExit)).toBe(true);

  const configured = makeOtlpLayer({ OTEL_EXPORTER_OTLP_ENDPOINT: "http://127.0.0.1:4318" });
  const configuredExit = yield* Layer.build(configured).pipe(Effect.result);
  expect(Result.isSuccess(configuredExit)).toBe(true);
});

const testSandboxFailClosed = Effect.fn("Phase4Obs.sandboxFailClosed")(function* () {
  const fs = yield* FileSystem.FileSystem;
  const dir = yield* fs.makeTempDirectoryScoped({ prefix: "gwh-p4-sbx-fail-" });
  const baseLayer = yield* makeSandboxEnv({ dir, configJson: "{}", sandboxEnabled: true });

  const missingMod = yield* Layer.build(CommandSandbox.layer.pipe(Layer.provide(baseLayer))).pipe(
    Effect.result,
  );
  expect(Result.isFailure(missingMod)).toBe(true);

  const badRegexDir = yield* fs.makeTempDirectoryScoped({ prefix: "gwh-p4-sbx-regex-" });
  const badRegexBase = yield* makeSandboxEnv({
    dir: badRegexDir,
    configJson: '{"bash":{"deniedPatterns":["[unclosed"]}}',
    sandboxEnabled: false,
  });
  const badRegex = yield* Layer.build(CommandSandbox.layer.pipe(Layer.provide(badRegexBase))).pipe(
    Effect.result,
  );
  expect(Result.isFailure(badRegex)).toBe(true);
});

const testSandboxRuntimeWrapping = Effect.fn("Phase4Obs.sandboxWrap")(function* () {
  const fs = yield* FileSystem.FileSystem;
  const dir = yield* fs.makeTempDirectoryScoped({ prefix: "gwh-p4-sbx-wrap-" });
  const baseLayer = yield* makeSandboxEnv({
    dir,
    configJson: '{"protectedPaths":["custom.secret"],"sandbox":{"allowedDomains":["example.com"]}}',
    sandboxEnabled: true,
  });

  let capturedConfig: Record<string, unknown> | undefined;
  let resetCalled = false;
  const fakeRuntime: SandboxRuntimeModule = {
    SandboxManager: {
      initialize: (cfg) => {
        capturedConfig = cfg;
        return Promise.resolve();
      },
      wrapWithSandbox: (cmd) => Promise.resolve(`sandboxed(${cmd})`),
      getLinuxGlobPatternWarnings: () => [],
      reset: () => {
        resetCalled = true;
        return Promise.resolve();
      },
    },
  };

  yield* Effect.scoped(
    Effect.gen(function* () {
      const services = yield* Layer.build(
        CommandSandbox.makeLayer(() => Effect.succeed(fakeRuntime)).pipe(Layer.provide(baseLayer)),
      );
      const sandbox = Context.get(services, CommandSandbox);
      expect(sandbox.enabled).toBe(true);
      const wrapped = yield* sandbox.prepareCommand("cat README.md");
      expect(wrapped).toBe("sandboxed(cat README.md)");
    }),
  );

  expect(resetCalled).toBe(true);
  const fsCfg = capturedConfig?.["filesystem"] as
    | { readonly denyRead: ReadonlyArray<string>; readonly denyWrite: ReadonlyArray<string> }
    | undefined;
  expect(fsCfg?.denyRead).toContain("~/.ssh");
  expect(fsCfg?.denyWrite).toContain("custom.secret");
  expect(capturedConfig?.["failIfUnavailable"]).toBe(true);
  expect(capturedConfig?.["allowUnsandboxedCommands"]).toBe(false);
});

const runEightMutatingAnchorCalls = Effect.fn("Phase4Obs.eightAnchorCalls")(function* (
  anchor: TaskAnchor["Service"],
  dir: string,
) {
  for (let i = 1; i <= 7; i += 1) {
    const res = yield* anchor.afterCall({
      tool: "edit",
      params: { path: `f${i}.ts` },
      output: "ok",
      failed: false,
      rootRealPath: dir,
    });
    expect(Option.isNone(res)).toBe(true);
  }
  return yield* anchor.afterCall({
    tool: "edit",
    params: { path: "f8.ts" },
    output: "ok",
    failed: false,
    rootRealPath: dir,
  });
});

const testTaskAnchorCadenceAndSilence = Effect.fn("Phase4Obs.taskAnchor")(function* () {
  const fs = yield* FileSystem.FileSystem;
  const dir = yield* fs.makeTempDirectoryScoped({ prefix: "gwh-p4-anchor-" });
  const baseLayer = Layer.mergeAll(WorkspaceConfig.layer(dir), WorkspaceGuard.layer(dir));
  const storeLayer = TaskStore.layer.pipe(Layer.provideMerge(baseLayer));
  const anchorLayer = TaskAnchor.layer.pipe(Layer.provideMerge(storeLayer));
  const services = yield* Layer.build(anchorLayer);
  const store = Context.get(services, TaskStore);
  const anchor = Context.get(services, TaskAnchor);

  const emptyCall = yield* anchor.afterCall({
    tool: "write",
    params: { path: "a.ts" },
    output: "ok",
    failed: false,
    rootRealPath: dir,
  });
  expect(Option.isNone(emptyCall)).toBe(true);

  yield* store.setPlan({
    goal: `Very long goal ${Str.repeat(300)("x")}`,
    tasks: [{ id: "T1", title: "Long task title", status: "in_progress" }],
  });

  const eighth = yield* runEightMutatingAnchorCalls(anchor, dir);
  expect(Option.isSome(eighth)).toBe(true);
  const footer = Option.getOrElse(eighth, () => "");
  expect(footer).toContain("[Active task]");
  expect(utf8Encoder.encode(footer).byteLength).toBeLessThanOrEqual(250);

  const failedVerify = yield* anchor.afterCall({
    tool: "verify",
    params: {},
    output: "Verification FAIL: 0/1 check(s) passed.",
    failed: false,
    rootRealPath: dir,
  });
  expect(Option.isSome(failedVerify)).toBe(true);

  yield* store.updateTask({ id: "T1", status: "done" });
  const doneCall = yield* anchor.afterCall({
    tool: "verify",
    params: {},
    output: "Verification FAIL: 0/1 check(s) passed.",
    failed: false,
    rootRealPath: dir,
  });
  expect(Option.isNone(doneCall)).toBe(true);
});

const testTraceSessionPrefix = Effect.fn("Phase4Obs.sessionPrefix")(function* () {
  const fs = yield* FileSystem.FileSystem;
  const pathService = yield* Path.Path;
  const dir = yield* fs.makeTempDirectoryScoped({ prefix: "gwh-p4-sess-" });
  const app = yield* acquireTestApp(makeConfig({ cwd: dir }));
  const { sessionId } = yield* initializeSession({ handler: app.handler });
  expect(sessionId).not.toBeNull();

  const res = yield* callTool({
    handler: app.handler,
    id: 2,
    name: "ls",
    args: {},
    sessionId,
  });
  expect(res.isError).toBe(false);

  const traceDir = pathService.join(dir, ".harness", "traces");
  const dirEntries = yield* fs.readDirectory(traceDir);
  const traceFile = Option.getOrElse(Arr.findFirst(dirEntries, Str.endsWith(".jsonl")), () => "");
  const raw = yield* fs.readFileString(pathService.join(traceDir, traceFile), "utf8");
  const firstLine = Option.getOrUndefined(
    Arr.findFirst(Str.split("\n")(Str.trim(raw)), (line) => line.length > 0),
  );
  const parsed = (yield* Schema.decodeUnknownEffect(UnknownFromJsonString)(firstLine)) as {
    readonly sessionPrefix: string;
    readonly tool: string;
  };
  expect(parsed.tool).toBe("ls");
  expect(parsed.sessionPrefix).toBe(Str.slice(0, 8)(sessionId ?? ""));
});

layer(NodeServices.layer, { excludeTestServices: true })(
  "Phase 4: OTLP, Sandbox fail-closed, TaskAnchor, and trace sessionPrefix",
  (it) => {
    it.effect("initializes OTLP layer cleanly when configured", () =>
      testOtlpLayerInitialization(),
    );
    it.effect("fails closed when sandbox runtime is missing or regex invalid", () =>
      testSandboxFailClosed(),
    );
    it.effect("configures denyRead/denyWrite and wraps commands when runtime is available", () =>
      testSandboxRuntimeWrapping(),
    );
    it.effect(
      "recites <=250B active task at cadence 8, on failed verify, and stays silent when done",
      () => testTaskAnchorCadenceAndSilence(),
    );
    it.effect("records HTTP sessionPrefix into .harness/traces/*.jsonl", () =>
      testTraceSessionPrefix(),
    );
  },
);
