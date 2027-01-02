import { TodoId } from "@t3tools/contracts/baseSchemas";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import { Todo, TodoStatus, TodoText } from "@t3tools/contracts/todo";
import * as Schema from "effect/Schema";
import * as McpSchema from "effect/ai/McpSchema";
import * as Tool from "effect/ai/Tool";
import * as Toolkit from "effect/ai/Toolkit";

import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as ProjectTodos from "../../../todos/ProjectTodos.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";

const shared = {
  failure: OrchestratorMcpFailure,
  failureMode: "return" as const,
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    ThreadManagementService.ThreadManagementService,
    ProjectTodos.ProjectTodos,
  ],
};

/** A to-do as an agent reads it. A cut one has no revision: it cannot be changed unread. */
const ReadTodo = Schema.Struct({ ...Todo.fields, revision: Schema.optional(Schema.String) });
/** A change that another machine gets later has no to-do to show yet. */
const Changed = Schema.Struct({
  todo: Schema.optional(ReadTodo),
  note: Schema.optional(Schema.String),
});

const ListTodosTool = Tool.make("list_todos", {
  ...shared,
  description:
    "List the open tasks in the user's Project tasks list for this thread's project in T3 Code. Not your own task plan or delegated tasks.",
  parameters: Schema.Struct({
    includeCompleted: Schema.optional(Schema.Boolean).annotate({
      description: "Also return the latest completed ones.",
    }),
    todoId: Schema.optional(TodoId).annotate({
      description: "Return only this task, with its text in full.",
    }),
  }),
  success: Schema.Struct({ todos: Schema.Array(ReadTodo), completedCount: Schema.Number }),
})
  .annotate(Tool.Title, "List project tasks")
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients);

const AddTodoTool = Tool.make("add_todo", {
  ...shared,
  description: "Add a task to the user's Project tasks list for this project, only when they ask.",
  parameters: Schema.Struct({ text: TodoText }),
  success: Changed,
})
  .annotate(Tool.Title, "Add a project task")
  .annotate(Tool.Destructive, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients);

const UpdateTodoTool = Tool.make("update_todo", {
  ...shared,
  description:
    "Change a task of the user's Project tasks list. Set status to doing when you begin one from the list, to done once its work is finished and checked, and to todo to give it back. Leave it open while anything is unfinished, failing or waiting on the user. Reword it only when the user asks.",
  parameters: Schema.Struct({
    todoId: TodoId,
    revision: Schema.String.check(Schema.isMaxLength(16)).annotate({
      description: "The revision given with the task. list_todos returns the current one.",
    }),
    status: Schema.optional(TodoStatus),
    text: Schema.optional(TodoText),
  }),
  success: Changed,
})
  .annotate(Tool.Title, "Update a project task")
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients);

export const TodosToolkit = Toolkit.make(ListTodosTool, AddTodoTool, UpdateTodoTool);
