import {
  SessionManager,
  type ExtensionAPI,
  type ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import {
  fauxAssistantMessage,
  fauxText,
  fauxToolCall,
  type JsonValue,
} from "@earendil-works/pi-ai";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Type, type TSchema } from "typebox";
import { Value } from "typebox/value";
import { describe, expect, onTestFinished, test } from "vite-plus/test";
import { AGENT_LINEAGE_ENTRY_TYPE, agentLineageRecord } from "@ian-pascoe/pi-utils/agent-lineage";
import { expectToolOutputMatches } from "@ian-pascoe/pi-utils/tool-testing";
import { ensureReferenceOrigin } from "../src/context-store.js";
import { registerContextTools } from "../src/context-tools.js";

interface ToolInput {
  action: string;
  scope?: string;
  name?: string;
  content?: string;
  query?: string;
  ref?: string;
  window?: string;
  type?: string;
  role?: string;
  offset?: number;
  limit?: number;
}
interface RegisteredTool {
  name: string;
  executionMode?: string;
  outputSchema?: TSchema;
  execute(
    id: string,
    params: ToolInput,
    signal: AbortSignal | undefined,
    update: undefined,
    ctx: ExtensionContext,
  ): Promise<{
    content: Array<{ type: string; text?: string }>;
    details?: JsonValue;
    structuredContent?: JsonValue;
  }>;
}
/** Independent reference conversion for the camelCase text/details to the script-facing keys. */
function snakeCaseKeys(value: JsonValue | undefined): JsonValue | undefined {
  if (Array.isArray(value)) return value.map((item) => snakeCaseKeys(item) ?? null);
  // oxlint-disable-next-line anti-slop/no-runtime-typeof -- SAFETY: Test input is JSON this suite just parsed; this separates object nodes from primitives.
  if (value === null || typeof value !== "object" || value === undefined) return value;
  return Object.fromEntries(
    Object.entries(value).map(([key, entry]) => [
      key.replace(/([a-z0-9])([A-Z])/g, "$1_$2").toLowerCase(),
      snakeCaseKeys(entry) ?? null,
    ]),
  );
}
function harness(manager = SessionManager.inMemory()) {
  const tools = new Map<string, RegisteredTool>();
  const api = {
    registerTool(tool: RegisteredTool) {
      tools.set(tool.name, tool);
    },
    appendEntry(customType: string, data: JsonValue) {
      manager.appendCustomEntry(customType, data);
    },
  };
  // oxlint-disable-next-line anti-slop/no-chained-type-assertions -- SAFETY: This framework boundary supplies all ExtensionAPI members used by these tool registrations; persistence is the real SessionManager.
  registerContextTools(api as unknown as ExtensionAPI);
  // oxlint-disable-next-line anti-slop/no-chained-type-assertions -- SAFETY: The tools consume only sessionManager from this framework context; no internal storage collaborator is mocked.
  const ctx = { sessionManager: manager } as unknown as ExtensionContext;
  return {
    manager,
    ensureOrigin() {
      ensureReferenceOrigin(api, manager);
    },
    async run(name: string, input: ToolInput) {
      const tool = tools.get(name);
      if (!tool) throw new Error(`Missing tool ${name}`);
      const result = await tool.execute("test-call", input, undefined, undefined, ctx);
      return result.content.map((item) => item.text ?? "").join("\n");
    },
    /** The value a codemode script receives, checked against the tool's declared schema. */
    async structured(name: string, input: ToolInput) {
      const tool = tools.get(name);
      if (tool === undefined) throw new Error(`Missing tool ${name}`);
      const result = await tool.execute("test-call", input, undefined, undefined, ctx);
      const text = result.content.map((item) => item.text ?? "").join("\n");
      expectToolOutputMatches(tool, result);
      // The model's text and persisted details keep camelCase; scripts get the snake_case value.
      expect(JSON.parse(text)).toEqual(result.details);
      expect(result.structuredContent).toEqual(snakeCaseKeys(JSON.parse(text)));
      expect(JSON.stringify(result.structuredContent)).not.toMatch(/"[a-z]+[A-Z]\w*":/);
      return result.structuredContent;
    },
  };
}

describe("Context History tools", () => {
  test("origin records preserve references through multiple native forks", async () => {
    const dir = mkdtempSync(join(tmpdir(), "pi-context-multifork-"));
    onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
    const original = SessionManager.create(dir, dir);
    original.appendMessage(fauxAssistantMessage("Original task"));
    const parent = harness(original);
    parent.ensureOrigin();
    const firstFile = original.getSessionFile();
    if (!firstFile) throw new Error("Missing original journal");
    const childManager = SessionManager.forkFrom(firstFile, dir, dir);
    const child = harness(childManager);
    child.ensureOrigin();
    const inheritedRef = /"ref":"([^"]+)"/.exec(
      await child.run("context_history", { action: "list" }),
    )?.[1];
    const childFile = childManager.getSessionFile();
    if (!inheritedRef || !childFile) throw new Error("Missing child provenance");
    const grandchild = harness(SessionManager.forkFrom(childFile, dir, dir));
    grandchild.ensureOrigin();
    expect(
      await grandchild.run("context_history", { action: "read", ref: inheritedRef }),
    ).toContain("Original task");
    const childOnly = childManager.appendMessage(fauxAssistantMessage("Child-only content"));
    const forged = `context:${original.getSessionId()}:${childOnly}`;
    await expect(child.run("context_history", { action: "read", ref: forged })).rejects.toThrow(
      /source session/i,
    );
    await expect(child.run("context_history", { action: "list", window: forged })).rejects.toThrow(
      /source session/i,
    );
  });
  test("browses native windows and reads archived items without exposing siblings", async () => {
    const f = harness();
    const old = f.manager.appendMessage({
      role: "user",
      content: "ARCHIVED original",
      timestamp: 0,
    });
    const later = f.manager.appendMessage({ role: "user", content: "Recent task", timestamp: 1 });
    f.manager.appendCompaction("Handoff", later, 100);
    const windows = await f.run("context_history", { action: "windows" });
    expect(windows).toContain('"total":2');
    const ref = `context:${f.manager.getSessionId()}:${old}`;
    expect(await f.run("context_history", { action: "read", ref })).toContain("ARCHIVED original");
    expect(await f.run("context_history", { action: "search", query: "ARCHIVED" })).toContain(ref);
    f.manager.branch(old);
    const sibling = f.manager.appendMessage({
      role: "user",
      content: "ABANDONED sibling",
      timestamp: 2,
    });
    f.manager.branch(old);
    expect(await f.run("context_history", { action: "search", query: "ABANDONED" })).toContain(
      '"matches":[]',
    );
    await expect(
      f.run("context_history", {
        action: "read",
        ref: `context:${f.manager.getSessionId()}:${sibling}`,
      }),
    ).rejects.toThrow(/selected branch/);
    await expect(harness().run("context_history", { action: "read", ref })).rejects.toThrow(
      /selected branch/,
    );
    await expect(f.run("context_history", { action: "read", ref: "/etc/passwd" })).rejects.toThrow(
      /source-qualified/,
    );
  });
});

describe("Context Notes tools", () => {
  test("bounds pages, deletes, restores the selected branch, and ignores unknown versions", async () => {
    const f = harness();
    for (let i = 0; i < 21; i++)
      await f.run("context_notes", {
        action: "write",
        name: `note-${String(i).padStart(2, "0")}`,
        content: "x".repeat(2500),
      });
    expect(await f.run("context_notes", { action: "list", limit: 2000 })).toContain(
      '"nextOffset":20',
    );
    expect(await f.run("context_notes", { action: "list", offset: 20 })).toContain(
      '"name":"note-20"',
    );
    const leaf = f.manager.getLeafId();
    if (!leaf) throw new Error("Expected a Note entry");
    await f.run("context_notes", { action: "delete", name: "note-00" });
    await expect(f.run("context_notes", { action: "read", name: "note-00" })).rejects.toThrow(
      /not found/,
    );
    f.manager.branch(leaf);
    expect(
      await f.run("context_notes", { action: "read", name: "note-00", offset: 2499 }),
    ).toContain('"content":"x"');
    f.manager.appendCustomEntry("pi-context-note", {
      version: 99,
      name: "note-00",
      content: "UNSUPPORTED DATA",
      sourceSession: f.manager.getSessionId(),
    });
    expect(await f.run("context_notes", { action: "read", name: "note-00" })).not.toContain(
      "UNSUPPORTED DATA",
    );
  });
});

describe("History filters and search", () => {
  test("type/role filters narrow list and search offsets address read", async () => {
    const f = harness();
    f.manager.appendMessage({ role: "user", content: "Where is config?", timestamp: 0 });
    f.manager.appendMessage(
      fauxAssistantMessage([
        fauxText("Checking."),
        fauxToolCall("bash", { command: "cat config.json" }, { id: "call-a" }),
      ]),
    );
    f.manager.appendMessage({
      role: "toolResult",
      toolCallId: "call-a",
      toolName: "bash",
      content: [{ type: "text", text: "export const a = 1;" }],
      isError: false,
      timestamp: 1,
    });
    f.manager.appendCustomEntry("pi-todo-state", { tasks: [] });

    expect(
      await f.structured("context_history", { action: "list", type: "message" }),
    ).toMatchObject({ total: 3, next_offset: null });
    expect(
      await f.structured("context_history", { action: "list", type: "custom", role: "user" }),
    ).toMatchObject({ total: 0 });
    const listed = JSON.parse(
      await f.run("context_history", { action: "list", role: "toolResult" }),
    );
    expect(listed.items).toHaveLength(1);
    const read = JSON.parse(
      await f.run("context_history", { action: "read", ref: listed.items[0].ref }),
    );
    expect(read.content).toContain('"toolName":"bash"');

    const found = JSON.parse(
      await f.run("context_history", {
        action: "search",
        query: "config.json",
        type: "message",
      }),
    );
    expect(found.matches.length).toBeGreaterThan(0);
    for (const match of found.matches) {
      const chunk = JSON.parse(
        await f.run("context_history", {
          action: "read",
          ref: match.ref,
          offset: match.offset,
          limit: 11,
        }),
      );
      expect(chunk.content).toBe("config.json");
    }
  });

  test("search skips the in-flight call that ran it but finds the same text elsewhere", async () => {
    const f = harness();
    f.manager.appendMessage({ role: "user", content: "needle earlier", timestamp: 0 });
    f.manager.appendMessage(
      fauxAssistantMessage([
        fauxText("Looking up needle"),
        fauxToolCall("context_history", { action: "search", query: "needle" }, { id: "test-call" }),
        fauxToolCall(
          "context_history",
          { action: "search", query: "needle" },
          { id: "other-call" },
        ),
      ]),
    );
    const found = JSON.parse(await f.run("context_history", { action: "search", query: "needle" }));
    expect(found.matches).toHaveLength(3);
    const own = JSON.parse(
      await f.run("context_history", { action: "search", query: "test-call" }),
    );
    expect(own.matches).toEqual([]);
  });
});

/** Persisted sessions in one session folder: a root agent and children carrying lineage records. */
function agentTree() {
  const dir = mkdtempSync(join(tmpdir(), "pi-context-lineage-"));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  const persisted = (manager: SessionManager) => {
    // Pi writes a session file only once it has an assistant message.
    manager.appendMessage(fauxAssistantMessage("ready"));
    return harness(manager);
  };
  const root = persisted(SessionManager.create(dir, dir));
  const rootSessionId = root.manager.getSessionId();
  const child = (agentId: string, parentAgentId: string | null = null) => {
    const manager = SessionManager.create(dir, dir);
    manager.appendCustomEntry(
      AGENT_LINEAGE_ENTRY_TYPE,
      agentLineageRecord({
        sessionId: manager.getSessionId(),
        rootSessionId,
        agentId,
        parentAgentId,
      }),
    );
    return persisted(manager);
  };
  const unrelated = () => persisted(SessionManager.create(dir, dir));
  return { root, child, unrelated };
}

describe("Lineage Notes", () => {
  test("lineage covers ancestors and descendants at every depth, never siblings or outsiders", async () => {
    const tree = agentTree();
    const explorer = tree.child("explorer");
    const reader = tree.child("explorer.reader", "explorer");
    const sibling = tree.child("reviewer");
    const unrelated = tree.unrelated();
    for (const [agent, f] of Object.entries({
      root: tree.root,
      explorer,
      reader,
      sibling,
      unrelated,
    }))
      await f.run("context_notes", {
        action: "write",
        name: agent,
        content: `marker from ${agent}`,
      });
    const owners = async (f: ReturnType<typeof harness>) => {
      const found = await f.structured("context_notes", {
        action: "search",
        scope: "lineage",
        query: "marker",
      });
      return Value.Parse(
        Type.Object({ matches: Type.Array(Type.Object({ agent: Type.String() })) }),
        found,
      )
        .matches.map((match) => match.agent)
        .sort();
    };
    expect(await owners(tree.root)).toEqual(["explorer", "explorer.reader", "reviewer", "root"]);
    expect(await owners(explorer)).toEqual(["explorer", "explorer.reader", "root"]);
    expect(await owners(reader)).toEqual(["explorer", "explorer.reader", "root"]);
    expect(await owners(unrelated)).toEqual(["root"]);
    const outsiderRef = Value.Parse(
      Type.Object({ notes: Type.Array(Type.Object({ ref: Type.String() })) }),
      await unrelated.structured("context_notes", { action: "list" }),
    ).notes[0]!.ref;
    await expect(
      explorer.run("context_notes", { action: "read", ref: outsiderRef }),
    ).rejects.toThrow(/not in this agent's lineage/);
  });

  test("a Lineage Note reads live by ref, and copy keeps an unlinked snapshot", async () => {
    const tree = agentTree();
    await tree.root.run("context_notes", { action: "write", name: "plan", content: "v1" });
    const explorer = tree.child("explorer");
    const listed = Value.Parse(
      Type.Object({ notes: Type.Array(Type.Object({ name: Type.String(), ref: Type.String() })) }),
      await explorer.structured("context_notes", { action: "list", scope: "lineage" }),
    );
    const ref = listed.notes.find((note) => note.name === "plan")?.ref;
    if (!ref) throw new Error("The root's Note was not listed");

    expect(await explorer.structured("context_notes", { action: "read", ref })).toMatchObject({
      name: "plan",
      content: "v1",
    });
    await explorer.run("context_notes", { action: "copy", ref });
    await tree.root.run("context_notes", { action: "append", name: "plan", content: "v2" });
    expect(await explorer.structured("context_notes", { action: "read", ref })).toMatchObject({
      content: "v1\nv2",
    });
    expect(
      await explorer.structured("context_notes", { action: "read", name: "plan" }),
    ).toMatchObject({ content: "v1" });

    await expect(explorer.run("context_notes", { action: "copy", ref })).rejects.toThrow(
      /already exists/,
    );
    await explorer.run("context_notes", { action: "copy", ref, name: "plan-latest" });
    expect(
      await explorer.structured("context_notes", { action: "read", name: "plan-latest" }),
    ).toMatchObject({ content: "v1\nv2" });

    await tree.root.run("context_notes", { action: "delete", name: "plan" });
    await expect(explorer.run("context_notes", { action: "read", ref })).rejects.toThrow(
      /not found/,
    );
  });

  test("a parent searches a child's History and reads the match from the child's session", async () => {
    const tree = agentTree();
    const explorer = tree.child("explorer");
    explorer.manager.appendMessage({ role: "user", content: "needle in child", timestamp: 1 });
    expect(
      await tree.root.structured("context_history", { action: "search", query: "needle in" }),
    ).toMatchObject({ matches: [] });
    const found = Value.Parse(
      Type.Object({
        matches: Type.Array(Type.Object({ ref: Type.String(), agent: Type.String() })),
      }),
      await tree.root.structured("context_history", {
        action: "search",
        scope: "lineage",
        query: "needle in",
      }),
    );
    expect(found.matches.map((match) => match.agent)).toEqual(["explorer"]);
    const ref = found.matches[0]?.ref ?? "";
    expect(await tree.root.structured("context_history", { action: "read", ref })).toMatchObject({
      resolved_in_session: explorer.manager.getSessionId(),
      content: expect.stringContaining("needle in child"),
    });
    await expect(
      tree.root.run("context_history", { action: "list", scope: "lineage" }),
    ).rejects.toThrow(/search/);
  });
});

describe("structured results for codemode scripts", () => {
  test("context_notes and context_history return schema-valid structuredContent for every action", async () => {
    const f = harness();
    expect(
      await f.structured("context_notes", {
        action: "write",
        name: "task",
        content: "# Task\nBlue",
      }),
    ).toEqual({ action: "write", name: "task", saved: true });
    await f.structured("context_notes", { action: "append", name: "task", content: "widget" });
    expect(await f.structured("context_notes", { action: "list" })).toMatchObject({
      notes: [{ name: "task", characters: 18 }],
      total: 1,
      next_offset: null,
    });
    expect(
      await f.structured("context_notes", { action: "read", name: "task", offset: 7, limit: 4 }),
    ).toMatchObject({ name: "task", content: "Blue", offset: 7, total_characters: 18 });
    expect(
      await f.structured("context_notes", { action: "search", query: "Blue", name: "task" }),
    ).toMatchObject({ matches: [{ name: "task", offset: 7 }], next_offset: null });
    expect(await f.structured("context_notes", { action: "delete", name: "task" })).toEqual({
      action: "delete",
      name: "task",
      saved: true,
    });

    const messageId = f.manager.appendMessage({
      role: "user",
      content: "needle in a haystack",
      timestamp: 0,
    });
    f.ensureOrigin();
    const ref = `context:${f.manager.getSessionId()}:${messageId}`;
    expect(await f.structured("context_history", { action: "windows" })).toMatchObject({
      total: 1,
      next_offset: null,
    });
    expect(await f.structured("context_history", { action: "list" })).toMatchObject({
      items: expect.arrayContaining([expect.objectContaining({ ref, type: "message" })]),
      next_offset: null,
    });
    expect(await f.structured("context_history", { action: "read", ref, limit: 40 })).toMatchObject(
      { ref, format: "recorded-entry-json", offset: 0 },
    );
    expect(
      await f.structured("context_history", { action: "search", query: "needle" }),
    ).toMatchObject({ matches: [{ ref }], next_offset: null });
  });
});
