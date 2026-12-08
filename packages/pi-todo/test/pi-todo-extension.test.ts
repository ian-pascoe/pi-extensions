import type { JsonValue } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { expectToolOutputMatches } from "@ian-pascoe/pi-utils/tool-testing";
import type { TSchema } from "typebox";
import { describe, expect, test } from "vite-plus/test";
import todoExtension from "../src/index.js";
import type { TodoActionInput, TodoToolDetails } from "../src/todo-list.js";

type TodoToolResult = {
  readonly content: ReadonlyArray<{ readonly type: string; readonly text?: string }>;
  readonly details?: TodoToolDetails;
  readonly structuredContent?: JsonValue;
};
type RegisteredTodoTool = {
  readonly name: string;
  readonly outputSchema?: TSchema;
  readonly parameters: TSchema;
  execute(
    toolCallId: string,
    params: TodoActionInput,
    signal: AbortSignal | undefined,
    onUpdate: undefined,
    context: ExtensionContext,
  ): Promise<TodoToolResult>;
};

function createHarness() {
  const entries: Array<{ readonly customType: string; readonly data: JsonValue }> = [];
  let tool: RegisteredTodoTool | undefined;
  const api = {
    appendEntry: (customType: string, data: JsonValue) => entries.push({ customType, data }),
    on: () => undefined,
    registerCommand: () => undefined,
    registerTool: (registered: RegisteredTodoTool) => {
      tool = registered;
    },
  };
  // oxlint-disable-next-line anti-slop/no-chained-type-assertions -- SAFETY: Exercises only the recorded ExtensionAPI methods in this boundary harness.
  todoExtension(api as unknown as ExtensionAPI);
  if (!tool) throw new Error("Missing registered todo tool");
  const registeredTool = tool;
  // oxlint-disable-next-line anti-slop/no-chained-type-assertions -- SAFETY: Supplies every ExtensionContext member read by todo tool execution.
  const context = {
    hasUI: false,
    mode: "print",
    sessionManager: { getBranch: () => [], getHeader: () => [] },
    abort: () => undefined,
    ui: { confirm: async () => true, notify: () => undefined, setWidget: () => undefined },
  } as unknown as ExtensionContext;
  const execute = (params: TodoActionInput) =>
    registeredTool.execute("call-todo", params, undefined, undefined, context);
  return { entries, tool: registeredTool, execute };
}

describe("Pi Todo extension", () => {
  test("CRUD actions keep monotonic IDs until clear and emit schema-valid structuredContent", async () => {
    const harness = createHarness();
    const run = async (params: TodoActionInput) => {
      const result = await harness.execute(params);
      expectToolOutputMatches(harness.tool, result);
      expect(result.structuredContent).toEqual(result.details);
      expect(result.structuredContent).not.toBe(result.details);
      return result.structuredContent;
    };

    expect(await run({ action: "add", title: "  First  ", description: "  Details  " })).toEqual({
      action: "add",
      task: { id: 1, title: "First", description: "Details", status: "pending" },
    });
    await run({ action: "add", title: "Second", status: "active" });
    expect(await run({ action: "update", id: 1, description: null, status: "completed" })).toEqual({
      action: "update",
      task: { id: 1, title: "First", status: "completed" },
    });
    await run({ action: "remove", id: 2 });
    expect(await run({ action: "add", title: "Third" })).toEqual({
      action: "add",
      task: { id: 3, title: "Third", status: "pending" },
    });
    expect(await run({ action: "list" })).toEqual({
      action: "list",
      tasks: [
        { id: 1, title: "First", status: "completed" },
        { id: 3, title: "Third", status: "pending" },
      ],
    });
    expect(await run({ action: "clear" })).toEqual({ action: "clear", cleared: 2 });
    expect(await run({ action: "add", title: "After clear" })).toEqual({
      action: "add",
      task: { id: 1, title: "After clear", status: "pending" },
    });

    await expect(harness.execute({ action: "update", id: 99, status: "active" })).rejects.toThrow(
      "Task #99 was not found",
    );
    await expect(harness.execute({ action: "add", title: "   " })).rejects.toThrow(
      "title must not be empty",
    );
  });

  test("batch add is atomic, assigns sequential IDs in one entry, and rejects invalid batches without mutating", async () => {
    const harness = createHarness();
    await harness.execute({ action: "add", title: "Existing" });

    await expect(
      harness.execute({ action: "add", tasks: [{ title: "Valid" }, { title: "   " }] }),
    ).rejects.toThrow("tasks[1].title must not be empty");
    await expect(
      harness.execute({ action: "add", title: "Single", tasks: [{ title: "Batch" }] }),
    ).rejects.toThrow("not both");
    expect(harness.entries).toHaveLength(1);

    const added = await harness.execute({
      action: "add",
      tasks: [{ title: "  First  ", description: "Details" }, { title: "Second" }],
      status: "active",
    });
    expectToolOutputMatches(harness.tool, added);
    expect(added.structuredContent).toEqual({
      action: "add",
      tasks: [
        { id: 2, title: "First", description: "Details", status: "active" },
        { id: 3, title: "Second", status: "active" },
      ],
    });
    expect(harness.entries).toHaveLength(2);
  });

  test("batch update is atomic and rejects missing or duplicate IDs without mutating", async () => {
    const harness = createHarness();
    await harness.execute({
      action: "add",
      tasks: [{ title: "One", description: "Old" }, { title: "Two" }],
    });

    await expect(
      harness.execute({
        action: "update",
        updates: [
          { id: 1, status: "completed" },
          { id: 9, status: "active" },
        ],
      }),
    ).rejects.toThrow("updates[1].id #9 was not found");
    await expect(
      harness.execute({
        action: "update",
        updates: [
          { id: 1, status: "completed" },
          { id: 1, title: "Dup" },
        ],
      }),
    ).rejects.toThrow("duplicates updates[0].id");
    expect(harness.entries).toHaveLength(1);

    const updated = await harness.execute({
      action: "update",
      updates: [
        { id: 2, status: "active" },
        { id: 1, status: "completed", title: "Uno", description: null },
      ],
    });
    expectToolOutputMatches(harness.tool, updated);
    expect(updated.structuredContent).toEqual({
      action: "update",
      tasks: [
        { id: 2, title: "Two", status: "active" },
        { id: 1, title: "Uno", status: "completed" },
      ],
    });
    expect(harness.entries).toHaveLength(2);
  });
});
