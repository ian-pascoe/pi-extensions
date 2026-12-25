import { recordToolRegistrations } from "@ian-pascoe/pi-utils/tool-testing";
import { expect, test } from "vite-plus/test";
import piTodoExtension from "../src/pi-todo-extension.js";

function registeredTodoTool() {
  const { pi, tools } = recordToolRegistrations();
  piTodoExtension(pi);
  const [todo] = tools;
  if (todo?.name !== "todo" || tools.length !== 1) throw new Error("Expected only the todo tool");
  return todo;
}

test("todo keeps null where it has a meaning: description null removes a description", () => {
  const todo = registeredTodoTool();
  const update = { action: "update", id: 1, description: null };
  expect(todo.prepareArguments?.(update)).toEqual(update);
  const batch = { action: "update", updates: [{ id: 1, description: null, title: null }] };
  expect(todo.prepareArguments?.(batch)).toEqual({
    action: "update",
    updates: [{ id: 1, description: null }],
  });
});
