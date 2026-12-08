/**
 * Offline SDK proofs for pi-todo: byte-identical prompt/history prefixes across turns, modes,
 * and reloads; real disk-write quarantine; and selected-branch restoration across tree nav/fork.
 */
import { chmodSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createAssistantMessageEventStream,
  fauxAssistantMessage,
  fauxToolCall,
  getCurrentSystemPrompt,
  getCurrentTools,
  InMemoryCredentialStore,
  InMemoryModelsStore,
  type AssistantMessage,
  type Message,
} from "@earendil-works/pi-ai";
import { getModel } from "@earendil-works/pi-ai/compat";
import {
  createAgentSession,
  createCodemodeExtension,
  DefaultResourceLoader,
  ModelRuntime,
  SessionManager,
  SettingsManager,
  type ExtensionError,
} from "@earendil-works/pi-coding-agent";
import { recordToolOutputs } from "@ian-pascoe/pi-utils/tool-testing";
import { describe, expect, onTestFinished, test } from "vite-plus/test";
import piTodoExtension from "../src/index.js";
import { TODO_PROMPT_GUIDELINE, TODO_PROMPT_SNIPPET } from "../src/pi-todo-extension.js";

const SNAPSHOT_HEADER = "Todo List state from the pi-todo extension (not a user message):";

interface CapturedRequest {
  readonly systemPrompt: string;
  readonly tools: string;
  readonly messages: Message[];
}

async function createFixture({
  systemPrompt = () => "Standing instructions: answer with the shortest correct turn.",
  manager,
  codemode = false,
}: {
  systemPrompt?: (() => string) | null;
  manager?: SessionManager;
  codemode?: boolean;
} = {}) {
  const cwd = await mkdtemp(join(tmpdir(), "pi-todo-sdk-"));
  onTestFinished(() => rm(cwd, { recursive: true, force: true }));
  const agentDir = join(cwd, "agent");
  const sessionManager = manager ?? SessionManager.create(cwd, join(cwd, "sessions"));
  const settingsManager = SettingsManager.inMemory(
    codemode
      ? {
          retry: { enabled: false },
          compaction: { enabled: false },
          codemode: { mode: "on" },
          defaultTools: ["read", "bash", "edit", "write", "codemode"],
        }
      : { retry: { enabled: false }, compaction: { enabled: false } },
  );
  const toolOutputs = recordToolOutputs((name) => session.getToolDefinition(name));
  const loader = new DefaultResourceLoader({
    cwd,
    agentDir,
    settingsManager,
    noExtensions: true,
    noSkills: true,
    noPromptTemplates: true,
    noThemes: true,
    noContextFiles: true,
    extensionFactories: [
      ...(codemode ? [createCodemodeExtension()] : []),
      piTodoExtension,
      toolOutputs.extension,
    ],
    systemPromptOverride: (base) => (systemPrompt ? systemPrompt() : base),
  });
  await loader.reload();
  const errors = loader.getExtensions().errors;
  if (errors.length > 0) throw new Error(`extension load failed: ${JSON.stringify(errors)}`);

  const modelRuntime = await ModelRuntime.create({
    credentials: new InMemoryCredentialStore(),
    modelsStore: new InMemoryModelsStore(),
    modelsPath: join(cwd, "models.json"),
    allowModelNetwork: false,
  });
  await modelRuntime.setRuntimeApiKey("anthropic", "TEST-NOT-A-REAL-KEY");
  const sessionOptions = {
    cwd,
    agentDir,
    model: getModel("anthropic", "claude-sonnet-4-5"),
    modelRuntime,
    resourceLoader: loader,
    sessionManager,
    settingsManager,
  };
  const { session } = await createAgentSession(
    codemode ? sessionOptions : { ...sessionOptions, noTools: "builtin" },
  );
  onTestFinished(() => session.dispose());
  onTestFinished(() => toolOutputs.check());

  const requests: CapturedRequest[] = [];
  const responses: AssistantMessage[] = [];
  session.agent.streamFunction = (currentModel, context, requestOptions) => {
    requestOptions?.signal?.throwIfAborted();
    requests.push({
      systemPrompt: getCurrentSystemPrompt(context.messages),
      tools: JSON.stringify(getCurrentTools(context.messages)),
      messages: structuredClone(context.messages),
    });
    const next = responses.shift();
    if (next === undefined) throw new Error("Unexpected model request");
    const message: AssistantMessage = {
      ...next,
      api: currentModel.api,
      provider: currentModel.provider,
      model: currentModel.id,
    };
    const stream = createAssistantMessageEventStream();
    queueMicrotask(() => {
      if (message.stopReason === "error" || message.stopReason === "aborted") {
        stream.push({ type: "error", reason: message.stopReason, error: message });
      } else if (message.stopReason !== "pending") {
        stream.push({ type: "done", reason: message.stopReason, message });
      }
    });
    return stream;
  };
  const extensionErrors: ExtensionError[] = [];
  await session.bindExtensions({ mode: "rpc", onError: (error) => extensionErrors.push(error) });
  return { cwd, manager: sessionManager, session, requests, responses, extensionErrors };
}

const toolCalls = (...calls: Array<ReturnType<typeof fauxToolCall>>): AssistantMessage =>
  fauxAssistantMessage(calls, { stopReason: "toolUse" });

const messageText = (message: Message | undefined): string =>
  message?.role === "user" && Array.isArray(message.content)
    ? message.content.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("")
    : "";

const snapshotTexts = (messages: readonly Message[]): string[] =>
  messages.flatMap((message) => {
    const text = messageText(message);
    return text.startsWith(SNAPSHOT_HEADER) ? [text] : [];
  });

function expectByteIdenticalPrefix(
  earlier: CapturedRequest,
  later: CapturedRequest,
  { samePrompt = true } = {},
): void {
  const first = earlier.messages[0];
  const comparedFrom = first?.role === "system" ? 1 : 0;
  if (comparedFrom === 1) expect(later.messages[0]).toEqual(first);
  expect(JSON.stringify(later.messages.slice(comparedFrom, earlier.messages.length))).toBe(
    JSON.stringify(earlier.messages.slice(comparedFrom)),
  );
  if (samePrompt) expect(later.systemPrompt).toBe(earlier.systemPrompt);
  expect(later.tools).toBe(earlier.tools);
}

describe("Todo cache prefix stability", () => {
  test("default prompt, full-list group, partial update, and unchanged turn keep a byte-identical prefix", async () => {
    const { session, requests, responses } = await createFixture({ systemPrompt: null });
    responses.push(
      toolCalls(
        fauxToolCall("todo", { action: "add", tasks: [{ title: "One" }, { title: "Two" }] }),
      ),
      toolCalls(fauxToolCall("todo", { action: "update", id: 1, status: "completed" })),
      fauxAssistantMessage("Advanced."),
      fauxAssistantMessage("Unchanged."),
    );
    await session.prompt("Plan and advance");
    await session.prompt("Anything else?");

    expect(requests).toHaveLength(4);
    expect(requests[0]!.systemPrompt).toContain(`- todo: ${TODO_PROMPT_SNIPPET}`);
    expect(requests[0]!.systemPrompt).toContain(`- ${TODO_PROMPT_GUIDELINE}`);
    expect(requests.map((request) => snapshotTexts(request.messages).length)).toEqual([0, 0, 1, 1]);
    for (let index = 1; index < requests.length; index++) {
      expectByteIdenticalPrefix(requests[index - 1]!, requests[index]!);
    }
  }, 30_000);

  test("codemode and direct multi-call groups each project one snapshot and preserve earlier prefixes", async () => {
    const { session, requests, responses } = await createFixture({ codemode: true });
    responses.push(
      toolCalls(
        fauxToolCall("codemode", {
          code: 'await tools.todo({ action: "add", title: "First" }); await tools.todo({ action: "add", title: "Second" }); return "ok";',
        }),
      ),
      fauxAssistantMessage("Planned."),
      toolCalls(
        fauxToolCall("todo", { action: "update", id: 1, status: "completed" }, { id: "direct-1" }),
        fauxToolCall("todo", { action: "update", id: 2, status: "active" }, { id: "direct-2" }),
      ),
      fauxAssistantMessage("Advanced."),
      fauxAssistantMessage("Unchanged."),
    );
    await session.prompt("Plan");
    await session.prompt("Advance");
    await session.prompt("Anything else?");

    expect(requests).toHaveLength(5);
    expect(snapshotTexts(requests[1]!.messages)).toEqual([
      `${SNAPSHOT_HEADER}\n[ ] #1 First\n[ ] #2 Second`,
    ]);
    expect(snapshotTexts(requests[3]!.messages)).toEqual([
      `${SNAPSHOT_HEADER}\n[ ] #1 First\n[ ] #2 Second`,
      `${SNAPSHOT_HEADER}\n[x] #1 First\n[>] #2 Second`,
    ]);
    expect(snapshotTexts(requests[4]!.messages)).toEqual(snapshotTexts(requests[3]!.messages));
    for (let index = 1; index < requests.length; index++) {
      expectByteIdenticalPrefix(requests[index - 1]!, requests[index]!);
    }
  }, 30_000);

  test("system prompt change on reload arrives after history while keeping the projected prefix", async () => {
    let prompt = "Standing instructions: work in the first checkout.";
    const { session, requests, responses } = await createFixture({ systemPrompt: () => prompt });
    responses.push(
      toolCalls(
        fauxToolCall("todo", { action: "add", tasks: [{ title: "One" }, { title: "Two" }] }),
      ),
      fauxAssistantMessage("Planned."),
      toolCalls(fauxToolCall("todo", { action: "update", id: 1, status: "completed" })),
      fauxAssistantMessage("Advanced."),
      fauxAssistantMessage("Moved."),
    );
    await session.prompt("Plan");
    await session.prompt("Advance");
    prompt = "Standing instructions: work in the second checkout.";
    await session.reload();
    await session.prompt("Continue here");

    const before = requests[3]!;
    const after = requests[4]!;
    expect(snapshotTexts(before.messages)).toHaveLength(1);
    expectByteIdenticalPrefix(before, after, { samePrompt: false });
    expect(after.systemPrompt).toContain("work in the second checkout");
    expect(after.messages.filter((message) => message.role === "system")).toHaveLength(2);
    // Timeout: five model requests and a reload through a real session, beyond the 20 s default.
  }, 30_000);
});

describe("Todo SDK durability and branching", () => {
  test.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
    "quarantines a failed Todo write while disk reopen keeps the acknowledged history",
    async () => {
      const f = await createFixture();
      f.responses.push(
        toolCalls(fauxToolCall("todo", { action: "add", title: "Acknowledged Task A" })),
        fauxAssistantMessage("Saved."),
      );
      await f.session.prompt("Start session");
      const acknowledged = f.manager
        .getBranch()
        .find((entry) => entry.type === "custom" && entry.customType === "pi-todo-state");
      const file = f.manager.getSessionFile();
      if (!acknowledged || !file) throw new Error("Missing acknowledged state or session file");

      const append = f.manager.appendCustomEntry.bind(f.manager);
      let appendFailure: unknown;
      f.manager.appendCustomEntry = (customType, data) => {
        if (customType !== "pi-todo-state") return append(customType, data);
        chmodSync(file, 0o400);
        try {
          return append(customType, data);
        } catch (error) {
          appendFailure = error;
          throw error;
        } finally {
          chmodSync(file, 0o600);
        }
      };
      f.responses.push(
        toolCalls(fauxToolCall("todo", { action: "add", title: "Unacknowledged Task" })),
      );
      await f.session.prompt("Attempt failing write");
      expect(appendFailure).toMatchObject({ code: "EACCES" });

      f.manager.appendCustomEntry = append;
      await f.session.prompt("Quarantined turn");
      await f.session.reload();
      await f.session.prompt("Still quarantined after reload");
      expect(f.requests).toHaveLength(3);
      expect(f.extensionErrors).toContainEqual(
        expect.objectContaining({
          event: "session_start",
          error: expect.stringContaining("Todo is disabled in this loaded session"),
        }),
      );

      const reopened = await createFixture({ manager: SessionManager.open(file) });
      reopened.responses.push(fauxAssistantMessage("Restored."));
      await reopened.session.prompt("Continue");
      const restored = snapshotTexts(reopened.requests[0]!.messages);
      expect(restored).toEqual([`${SNAPSHOT_HEADER}\n[ ] #1 Acknowledged Task A`]);
    },
  );

  test("restores selected-branch Tasks through tree navigation, reload, resume, and fork without duplicate snapshots", async () => {
    const f = await createFixture();
    f.responses.push(
      toolCalls(fauxToolCall("todo", { action: "add", title: "Selected Task" })),
      fauxAssistantMessage("Added."),
    );
    await f.session.prompt("Add Task");
    const firstLeaf = f.manager.getLeafId();
    if (!firstLeaf) throw new Error("Missing branch leaf");
    const original = snapshotTexts(f.requests[1]!.messages);

    f.responses.push(
      toolCalls(fauxToolCall("todo", { action: "update", id: 1, title: "Abandoned sibling Task" })),
      fauxAssistantMessage("Updated."),
    );
    await f.session.prompt("Update on sibling");
    await f.session.navigateTree(firstLeaf, { summarize: false });
    await f.session.reload();
    f.responses.push(
      toolCalls(fauxToolCall("todo", { action: "list" })),
      fauxAssistantMessage("Restored."),
    );
    await f.session.prompt("List after reload");
    expect(snapshotTexts(f.requests.at(-1)!.messages)).toEqual(original);
    expect(JSON.stringify(f.requests.at(-1)!.messages.at(-1))).toContain("Selected Task");
    expect(JSON.stringify(f.requests.at(-1)!.messages)).not.toContain("Abandoned sibling Task");

    const file = f.manager.getSessionFile();
    if (!file) throw new Error("Missing session file");
    for (const manager of [
      SessionManager.open(file),
      SessionManager.forkFrom(file, f.cwd, f.cwd),
    ]) {
      const restored = await createFixture({ manager });
      restored.responses.push(
        toolCalls(fauxToolCall("todo", { action: "list" })),
        fauxAssistantMessage("Inherited."),
      );
      await restored.session.prompt("List inherited");
      expect(snapshotTexts(restored.requests[1]!.messages)).toEqual(original);
      expect(JSON.stringify(restored.requests[1]!.messages.at(-1))).toContain("Selected Task");
      expect(restored.extensionErrors).toEqual([]);
    }
    expect(f.extensionErrors).toEqual([]);
  });
});
