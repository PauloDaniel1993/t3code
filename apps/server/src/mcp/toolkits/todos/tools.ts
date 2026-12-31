import { TodoId } from "@t3tools/contracts/baseSchemas";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import { Todo, TodoListResult, TodoText } from "@t3tools/contracts/todo";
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

const ListTodosTool = Tool.make("list_todos", {
  ...shared,
  description:
    "List the open to-dos in the user's Project tasks list for this thread's project in T3 Code. Not your own task plan or delegated tasks.",
  parameters: Schema.Struct({
    includeCompleted: Schema.optional(Schema.Boolean).annotate({
      description: "Also return the latest completed to-dos.",
    }),
    todoId: Schema.optional(TodoId).annotate({
      description: "Return only this to-do, with its text in full.",
    }),
  }),
  success: TodoListResult,
})
  .annotate(Tool.Title, "List project to-dos")
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients);

const AddTodoTool = Tool.make("add_todo", {
  ...shared,
  description: "Add a to-do to the user's Project tasks list for this project, only when they ask.",
  parameters: Schema.Struct({ text: TodoText }),
  success: Todo,
})
  .annotate(Tool.Title, "Add a project to-do")
  .annotate(Tool.Destructive, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients);

const CompleteTodoTool = Tool.make("complete_todo", {
  ...shared,
  description:
    "Mark a to-do of the user's Project tasks list done, once its work is finished and checked. Leave it open while anything is unfinished, failing or waiting on the user.",
  parameters: Schema.Struct({
    todoId: TodoId,
    revision: Schema.optional(Schema.String.check(Schema.isMaxLength(16))).annotate({
      description: "The revision given with a to-do that was sent to you; such a to-do needs it.",
    }),
  }),
  success: Todo,
})
  .annotate(Tool.Title, "Complete a project to-do")
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients);

const UpdateTodoTool = Tool.make("update_todo", {
  ...shared,
  description:
    "Reword a to-do of the user's Project tasks list, or move it back to To do, only when they ask.",
  parameters: Schema.Struct({
    todoId: TodoId,
    text: Schema.optional(TodoText),
    status: Schema.optional(Schema.Literal("todo")),
  }),
  success: Todo,
})
  .annotate(Tool.Title, "Update a project to-do")
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients);

const DeleteTodoTool = Tool.make("delete_todo", {
  ...shared,
  description: "Delete a to-do from the user's Project tasks list, only when they ask.",
  parameters: Schema.Struct({ todoId: TodoId }),
  success: Schema.Struct({ id: TodoId }),
})
  .annotate(Tool.Title, "Delete a project to-do")
  .annotate(Tool.Destructive, true)
  .annotate(Tool.Idempotent, true)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients);

export const TodosToolkit = Toolkit.make(
  ListTodosTool,
  AddTodoTool,
  CompleteTodoTool,
  UpdateTodoTool,
  DeleteTodoTool,
);
