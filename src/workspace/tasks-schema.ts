import { Schema } from "effect";

export class TaskStoreError extends Schema.TaggedError<TaskStoreError>()("TaskStoreError", {
  message: Schema.String,
}) {}

export const TaskStatusSchema = Schema.Literals(["pending", "in_progress", "done", "blocked"]);
export type TaskStatus = typeof TaskStatusSchema.Type;

export const TaskItemSchema = Schema.Struct({
  id: Schema.String,
  title: Schema.String,
  status: TaskStatusSchema,
  verify: Schema.optional(Schema.String),
  artifacts: Schema.String.pipe(Schema.Array, Schema.optional),
});
export type TaskItem = typeof TaskItemSchema.Type;

export const TaskPlanSchema = Schema.Struct({
  goal: Schema.String,
  scopePaths: Schema.String.pipe(Schema.Array, Schema.optional),
  tasks: Schema.Array(TaskItemSchema),
  updatedAt: Schema.optional(Schema.String),
});
export type TaskPlan = typeof TaskPlanSchema.Type;

export const TaskPlanFromString = Schema.fromJsonString(TaskPlanSchema, { space: 2 });

export interface TaskUpdateInput {
  readonly id: string;
  readonly status?: TaskStatus | undefined;
  readonly title?: string | undefined;
  readonly verify?: string | undefined;
  readonly artifacts?: ReadonlyArray<string> | undefined;
}
