import { Layer } from "effect";

import { BrowserManager } from "../../browser/manager";
import { ShadowCheckpoint } from "../../git/shadow-checkpoint";
import { LspManager } from "../../lsp/manager";
import { ProcessManager } from "../../process/manager";
import { FileFingerprints } from "../../workspace/file-fingerprints";
import { CommandSandbox } from "../../workspace/sandbox";
import { TaskStore } from "../../workspace/tasks";
import { ToolMiddleware } from "../middleware/tool-middleware";

const SandboxAndProcessLayer = ProcessManager.layer.pipe(Layer.provideMerge(CommandSandbox.layer));

/** @stability unstable */
export const ReadOnlyToolDepsLayer = Layer.mergeAll(
  ToolMiddleware.layer,
  FileFingerprints.layer,
  TaskStore.layer,
  LspManager.layer,
);

/** @stability unstable */
export const CodingToolDepsLayer = Layer.mergeAll(
  ToolMiddleware.layer,
  FileFingerprints.layer,
  SandboxAndProcessLayer,
  ShadowCheckpoint.layer,
  TaskStore.layer,
  LspManager.layer,
  BrowserManager.layer,
);
