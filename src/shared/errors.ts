import { Schema } from "effect";

export class WorkspacePathError extends Schema.TaggedError<WorkspacePathError>()(
  "WorkspacePathError",
  {
    path: Schema.String,
    root: Schema.String,
    message: Schema.String,
  },
) {}

export const formatUnknownError = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);
