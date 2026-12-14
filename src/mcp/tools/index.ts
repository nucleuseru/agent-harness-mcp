import { Effect, Layer, Option, Schema } from "effect";
import { Tool, Toolkit } from "effect/ai";
import { ChildProcessSpawner } from "effect/process";

import { runWorkspaceBash } from "../../workspace/bash";
import { WorkspaceGuard } from "../../workspace/confinement";
import { CommandSandbox, type CommandSandboxService } from "../../workspace/sandbox";
import {
  TOOL_OUTPUT_POLICIES,
  ToolMiddleware,
  ToolProgressReporter,
} from "../middleware/tool-middleware";
import { BatchToolkit, makeBatchToolkitLayer } from "./batch";
import { ReadFsToolkit, ReadFsToolkitLayer, WriteFsToolkit, WriteFsToolkitLayer } from "./fs";
import { mapToolError, ToolExecutionError } from "./shared";

export { ToolExecutionError };

const BashParams = Schema.Struct({
  command: Schema.String.annotate({
    description: "Shell command to execute in the workspace root",
  }),
  timeout: Schema.optional(Schema.Number.annotate({ description: "Optional timeout in seconds" })),
});

const BashTool = Tool.make("bash", {
  description: "Execute a bash command with working directory set to the workspace root.",
  parameters: BashParams,
  success: Schema.String,
  failure: ToolExecutionError,
})
  .annotate(Tool.Destructive, true)
  .annotate(Tool.OpenWorld, true);

const ExecToolkit = Toolkit.make(BashTool);

const toPrepareCommand = (sandbox: Option.Option<CommandSandboxService>) =>
  sandbox.pipe(
    Option.map((sb) => (cmd: string) => sb.prepareCommand(cmd)),
    Option.getOrUndefined,
  );

const ExecToolkitLayer = ExecToolkit.toLayer(
  Effect.gen(function* () {
    const guard = yield* WorkspaceGuard;
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const mw = yield* ToolMiddleware;
    const sandbox = yield* Effect.serviceOption(CommandSandbox);

    return ExecToolkit.of({
      bash: mw.text(
        "bash",
        Effect.fn("McpTools.bash")(function* (input: typeof BashParams.Type) {
          const reporterOpt = yield* ToolProgressReporter;
          const onOutputLine = Option.getOrUndefined(reporterOpt);
          return yield* runWorkspaceBash({
            spawner,
            cwd: guard.rootRealPath,
            command: input.command,
            timeoutSeconds: input.timeout,
            prepareCommand: toPrepareCommand(sandbox),
            onOutputLine,
          }).pipe(Effect.mapError(mapToolError("bash")));
        }),
        { mutated: true },
      ),
    });
  }),
);

const BaseReadOnlyToolkit = ReadFsToolkit;
const BaseCodingToolkit = Toolkit.merge(ReadFsToolkit, WriteFsToolkit, ExecToolkit);

/** @stability unstable */
export const ReadOnlyToolkit = Toolkit.merge(BaseReadOnlyToolkit, BatchToolkit);

/** @stability unstable */
export const CodingToolkit = Toolkit.merge(BaseCodingToolkit, BatchToolkit);

type CodingToolName = keyof typeof CodingToolkit.tools;

// Compile-time check: every key in TOOL_OUTPUT_POLICIES must be a registered coding tool.
const verifiedOutputPolicies: Readonly<Partial<Record<CodingToolName, unknown>>> =
  TOOL_OUTPUT_POLICIES;
void verifiedOutputPolicies;

/** @stability unstable */
export const ReadOnlyToolkitHandlersLayer = makeBatchToolkitLayer(BaseReadOnlyToolkit).pipe(
  Layer.provideMerge(ReadFsToolkitLayer),
);

/** @stability unstable */
export const CodingToolkitHandlersLayer = makeBatchToolkitLayer(BaseCodingToolkit).pipe(
  Layer.provideMerge(Layer.mergeAll(ReadFsToolkitLayer, WriteFsToolkitLayer, ExecToolkitLayer)),
);
