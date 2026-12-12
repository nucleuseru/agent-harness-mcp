import { Effect } from "effect";

import { makeExecutionHandlers, WriteToolkit } from "./execution-handlers";
import { makeFileMutationHandlers } from "./file-mutation-handlers";
import { mapToolError } from "./read-definitions";
import { loadWriteToolDeps } from "./write-deps";

export { WriteToolkit };

/** @stability unstable */
export const WriteToolkitLayer = WriteToolkit.toLayer(
  Effect.gen(function* () {
    const deps = yield* loadWriteToolDeps;
    return WriteToolkit.of({
      ...makeFileMutationHandlers({ ...deps, mapError: mapToolError }),
      ...makeExecutionHandlers({
        guard: deps.guard,
        fs: deps.fs,
        pathService: deps.pathService,
        spawner: deps.spawner,
        middleware: deps.middleware,
        envAllowlist: deps.config.bashEnvAllowlist,
        defaultTimeoutSeconds: deps.config.bashDefaultTimeoutSeconds,
        sandbox: deps.sandbox,
        checkpoints: deps.checkpoints,
      }),
    });
  }),
);
