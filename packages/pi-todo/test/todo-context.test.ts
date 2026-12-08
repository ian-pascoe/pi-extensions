import type { JsonObject, JsonValue } from "@earendil-works/pi-ai";
import { SessionManager, type ContextWithSystemEvent } from "@earendil-works/pi-coding-agent";
import { describe, expect, it } from "vite-plus/test";
import { CHECKPOINT_INSTRUCTION, projectTodoContext } from "../src/todo-context.js";

type Message = ContextWithSystemEvent["messages"][number];
const HEADER = "Todo List state from the pi-todo extension (not a user message):\n";
const CHECKPOINT = `\n\n${CHECKPOINT_INSTRUCTION}`;

const state = (manager: SessionManager, title: string | null) =>
  manager.appendCustomEntry("pi-todo-state", {
    nextId: title === null ? 1 : 2,
    tasks: title === null ? [] : [{ id: 1, title, status: "pending" }],
  });

const user = (manager: SessionManager, content: string) =>
  manager.appendMessage({ role: "user", content, timestamp: manager.getEntries().length });

const project = (manager: SessionManager, messages = manager.buildSessionContext().messages) =>
  projectTodoContext(manager.getBranch(), messages);

const snapshots = (messages: Message[]) =>
  messages.flatMap((message) =>
    message.role === "custom" && message.customType === "pi-todo-context" ? [message.content] : [],
  );

function assistantCalls(manager: SessionManager, ids: string[]): void {
  manager.appendMessage({
    role: "assistant",
    content: ids.map((id) => ({ type: "toolCall", id, name: "todo", arguments: {} })),
    api: "anthropic-messages",
    provider: "anthropic",
    model: "test",
    usage: {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason: "toolUse",
    timestamp: 1,
  });
}

function toolResult(
  manager: SessionManager,
  id: string,
  text?: string,
  isError = false,
  details: JsonObject = {},
): void {
  manager.appendMessage({
    role: "toolResult",
    toolCallId: id,
    toolName: "todo",
    content: [{ type: "text", text: text ?? `${id} saved at ${manager.getEntries().length}` }],
    isError,
    details,
    timestamp: 2,
  });
}

function codemodeResult(
  manager: SessionManager,
  id: string,
  text: string,
  isError = false,
  calledTodo = true,
): void {
  manager.appendMessage({
    role: "toolResult",
    toolCallId: id,
    toolName: "codemode",
    content: [{ type: "text", text }],
    isError,
    timestamp: 4,
    nestedCalls: {
      calls: calledTodo ? [{ id: `${id}/1`, name: "todo", status: "ok" }] : [],
      complete: true,
    },
  });
}

const fullList = (tasks: JsonValue) => ({ action: "list", tasks });
const task = (title: string): JsonObject[] => [{ id: 1, title, status: "pending" }];
const script = (output: string) => `Script completed\nWall time 0.1 seconds\nOutput:\n${output}`;
const shown = (tasks: JsonValue, action = "list") => JSON.stringify({ action, tasks });

describe("immutable Todo journal projection", () => {
  it("keeps snapshots at fixed positions, skips invalid/duplicate entries, and preserves foreign projections", () => {
    const manager = SessionManager.inMemory();
    user(manager, "Start");
    state(manager, "First");
    const first = project(manager);
    user(manager, "Continue");
    state(manager, "Second");
    state(manager, "Second");
    manager.appendCustomEntry("pi-todo-state", {
      nextId: 1,
      tasks: [{ id: 9, title: "Invalid", status: "pending" }],
    });
    const foreign: Message = {
      role: "custom",
      customType: "foreign",
      content: "Expanded by another extension",
      display: false,
      timestamp: 2,
    };
    const result = project(manager, [...manager.buildSessionContext().messages, foreign]);
    expect(result.slice(0, first.length)).toEqual(first);
    expect(snapshots(result)).toEqual([`${HEADER}[ ] #1 First`, `${HEADER}[ ] #1 Second`]);
    expect(result.at(-1)).toBe(foreign);
    expect(project(manager, result)).toEqual(result);

    state(manager, null);
    state(manager, null);
    expect(snapshots(project(manager)).at(-1)).toBe(`${HEADER}Todo List is empty`);
  });

  it("holds pre-cutoff compaction baseline fixed, anchoring past system messages, while later updates append", () => {
    const manager = SessionManager.inMemory();
    manager.appendMessage({ role: "system", content: "Instructions", timestamp: 0 });
    user(manager, "Old history");
    state(manager, "Before cutoff");
    const cutoff = user(manager, "Retained request");
    manager.appendMessage({ role: "system", content: "", toolsAdded: [], timestamp: 1 });
    state(manager, "Retained change");
    manager.appendCompaction("Summary", cutoff, 1000);

    const context = manager
      .buildSessionContext()
      .messages.filter((message) => message.role !== "system");
    const first = project(manager, context);
    expect(first.map((m) => m.role)).toEqual(["compactionSummary", "custom", "user", "custom"]);
    expect(snapshots(first)).toEqual([
      `${HEADER}[ ] #1 Before cutoff`,
      `${HEADER}[ ] #1 Retained change${CHECKPOINT}`,
    ]);

    user(manager, "New request");
    state(manager, "Newest");
    const nextContext = manager
      .buildSessionContext()
      .messages.filter((message) => message.role !== "system");
    expect(project(manager, nextContext).slice(0, first.length)).toEqual(first);
  });

  it("projects only a tool group's final state after all sibling results, even with duplicate call IDs", () => {
    const manager = SessionManager.inMemory();
    user(manager, "Update twice");
    assistantCalls(manager, ["same", "same"]);
    state(manager, "First");
    toolResult(manager, "same");
    state(manager, "Second");
    toolResult(manager, "same");

    const result = project(manager);
    expect(result.map((message) => message.role)).toEqual([
      "user",
      "assistant",
      "toolResult",
      "toolResult",
      "custom",
    ]);
    expect(snapshots(result)).toEqual([`${HEADER}[ ] #1 Second`]);
  });

  it("skips a Snapshot only when a direct todo group's last result carries the exact final list", () => {
    const manager = SessionManager.inMemory();
    user(manager, "Direct");
    assistantCalls(manager, ["a"]);
    state(manager, "Full");
    toolResult(manager, "a", "Added", false, { action: "add", tasks: task("Full") });
    expect(snapshots(project(manager))).toEqual([]);

    assistantCalls(manager, ["b", "c"]);
    state(manager, "Err");
    toolResult(manager, "b", "x", false, fullList(task("Err")));
    toolResult(manager, "c", "x", true, fullList(task("Err")));
    assistantCalls(manager, ["d"]);
    state(manager, "Stale");
    toolResult(manager, "d", "x", false, fullList(task("Old")));
    assistantCalls(manager, ["e"]);
    state(manager, "Partial");
    toolResult(manager, "e", "x", false, { action: "update", task: task("Partial")[0]! });

    expect(snapshots(project(manager))).toEqual([
      `${HEADER}[ ] #1 Err`,
      `${HEADER}[ ] #1 Stale`,
      `${HEADER}[ ] #1 Partial`,
    ]);
  });

  it("matches codemode JSON output against final state, ignoring unrelated scripts and handling noisy/oversized output", () => {
    const manager = SessionManager.inMemory();
    user(manager, "Codemode");

    // Skips when codemode prints exact final list object, bare task array, or stray prose before JSON.
    assistantCalls(manager, ["a"]);
    state(manager, "Exact");
    codemodeResult(manager, "a", script(`} ] "oops [ { \n${shown(task("Exact"))}`));
    assistantCalls(manager, ["b"]);
    state(manager, "Bare");
    codemodeResult(manager, "b", script(JSON.stringify(task("Bare"))));
    // Unrelated codemode call after a full-list todo result does not steal the anchor.
    assistantCalls(manager, ["c", "d"]);
    state(manager, "Anchored");
    toolResult(manager, "c", "list", false, fullList(task("Anchored")));
    codemodeResult(manager, "d", script(shown(task("Other"))), false, false);
    expect(snapshots(project(manager))).toEqual([]);

    // Keeps Snapshot for hidden, error, oversized, or desynchronized JSON output.
    assistantCalls(manager, ["e"]);
    state(manager, "Hidden");
    codemodeResult(manager, "e", script("added 1 task"));
    assistantCalls(manager, ["f"]);
    state(manager, "Failed");
    codemodeResult(manager, "f", script(shown(task("Failed"))), true);
    assistantCalls(manager, ["g"]);
    state(manager, "Big");
    codemodeResult(manager, "g", script(`${"x".repeat(70_000)}\n${shown(task("Big"))}`));
    assistantCalls(manager, ["h"]);
    state(manager, "Desynced");
    codemodeResult(manager, "h", script(`{ "oops\n${shown(task("Desynced"))}`));

    expect(snapshots(project(manager))).toEqual([
      `${HEADER}[ ] #1 Hidden`,
      `${HEADER}[ ] #1 Failed`,
      `${HEADER}[ ] #1 Big`,
      `${HEADER}[ ] #1 Desynced`,
    ]);
  });

  it("emits a Checkpoint Snapshot once for unfinished tail Tasks after compaction, and never when all are done", () => {
    const manager = SessionManager.inMemory();
    user(manager, "Old");
    state(manager, null);
    const cutoff = user(manager, "Plan");
    assistantCalls(manager, ["a"]);
    const records = [{ id: 1, title: "Build", status: "pending" }];
    manager.appendCustomEntry("pi-todo-state", { nextId: 2, tasks: records });
    toolResult(manager, "a", "Added", false, { action: "add", tasks: records });
    manager.appendCompaction("Handoff", cutoff, 1000);

    const first = project(manager);
    expect(snapshots(first)).toEqual([
      `${HEADER}Todo List is empty`,
      `${HEADER}[ ] #1 Build${CHECKPOINT}`,
    ]);

    const doneCutoff = user(manager, "Finish");
    manager.appendCustomEntry("pi-todo-state", {
      nextId: 2,
      tasks: [{ id: 1, title: "Build", status: "completed" }],
    });
    manager.appendCompaction("Done summary", doneCutoff, 1000);
    expect(snapshots(project(manager))).toEqual([`${HEADER}[ ] #1 Build`, `${HEADER}[x] #1 Build`]);
  });

  it("rejects missing, duplicate, or reordered anchors rather than relocating old snapshots", () => {
    const manager = SessionManager.inMemory();
    user(manager, "Anchor");
    state(manager, "Task");
    expect(() => project(manager, [])).toThrow("anchor is missing or ambiguous");
    const messages = manager.buildSessionContext().messages;
    expect(() => project(manager, [...messages, ...messages])).toThrow(
      "anchor is missing or ambiguous",
    );
    user(manager, "Later");
    state(manager, "Later Task");
    expect(() => project(manager, manager.buildSessionContext().messages.toReversed())).toThrow(
      "anchors are reordered",
    );
  });
});
