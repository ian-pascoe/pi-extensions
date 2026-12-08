import type { AssistantMessage } from "@earendil-works/pi-ai";
import {
  DefaultResourceLoader,
  ExtensionRunner,
  ModelRegistry,
  ModelRuntime,
  SessionManager,
  type SessionBeforeTreeEvent,
  type SessionShutdownEvent,
  type SessionStartEvent,
  type SessionTreeEvent,
  type TurnEndEvent,
  type TurnStartEvent,
} from "@earendil-works/pi-coding-agent";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { afterEach, describe, expect, test } from "vite-plus/test";
import { GIT_CHECKPOINT_UNDO_ENTRY_TYPE } from "../src/git-checkpoint-history.js";
import { createPiGitCheckpointsExtension } from "../src/pi-git-checkpoints-extension.js";

const temporaryDirectories: string[] = [];
const ZERO_USAGE = {
  input: 0,
  output: 0,
  cacheRead: 0,
  cacheWrite: 0,
  totalTokens: 0,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

interface GitCheckpointsHarness {
  readonly cwd: string;
  readonly notifications: string[];
  readonly runner: ExtensionRunner;
  readonly sessionManager: SessionManager;
  failNextUndoAppend(): void;
  selectChoice: string | undefined;
}

async function temporaryDirectory(prefix: string): Promise<string> {
  const directory = await mkdtemp(resolve(tmpdir(), prefix));
  temporaryDirectories.push(directory);
  return directory;
}

const assistantMessage = (text: string): AssistantMessage => ({
  role: "assistant",
  content: [{ type: "text", text }],
  api: "openai-completions",
  provider: "openai",
  model: "test-model",
  usage: ZERO_USAGE,
  stopReason: "stop",
  timestamp: Date.now(),
});

async function createHarness(hasUI = true): Promise<GitCheckpointsHarness> {
  const cwd = await temporaryDirectory("pi-git-checkpoints-lifecycle-cwd-");
  const agentDirectory = await temporaryDirectory("pi-git-checkpoints-lifecycle-agent-");
  const sessionDirectory = await temporaryDirectory("pi-git-checkpoints-lifecycle-session-");
  await mkdir(resolve(cwd, ".pi"));
  await writeFile(resolve(cwd, ".pi/settings.json"), "{}");
  await writeFile(resolve(agentDirectory, "settings.json"), "{}");

  const sessionManager = SessionManager.create(cwd, sessionDirectory);
  const resourceLoader = new DefaultResourceLoader({
    cwd,
    agentDir: agentDirectory,
    extensionFactories: [
      {
        name: "pi-git-checkpoints-lifecycle-test",
        factory: createPiGitCheckpointsExtension(() => agentDirectory),
      },
    ],
    noContextFiles: true,
    noPromptTemplates: true,
    noSkills: true,
    noThemes: true,
  });
  await resourceLoader.reload();
  const extensions = resourceLoader.getExtensions();
  expect(extensions.errors).toEqual([]);
  const modelRuntime = await ModelRuntime.create({
    authPath: resolve(agentDirectory, "auth.json"),
    modelsPath: null,
    refreshOnCreate: false,
  });
  const runner = new ExtensionRunner(
    extensions.extensions,
    extensions.runtime,
    cwd,
    sessionManager,
    new ModelRegistry(modelRuntime),
  );
  let failNextUndoAppend = false;
  const noop = () => undefined;
  runner.bindCore(
    {
      sendMessage: noop,
      sendUserMessage: noop,
      appendEntry: (customType, data) => {
        sessionManager.appendCustomEntry(customType, data);
        if (failNextUndoAppend && customType === GIT_CHECKPOINT_UNDO_ENTRY_TYPE) {
          failNextUndoAppend = false;
          throw new Error("injected session write failure after append");
        }
      },
      setSessionName: noop,
      getSessionName: noop,
      setLabel: noop,
      getActiveTools: () => [],
      getAllTools: () => [],
      getSettings: () => ({}),
      setActiveTools: noop,
      refreshTools: noop,
      getCommands: () => [],
      setModel: async () => true,
      getThinkingLevel: () => "medium",
      setThinkingLevel: noop,
    },
    {
      getModel: noop,
      getScopedModels: () => [],
      isIdle: () => true,
      isProjectTrusted: () => true,
      getSignal: noop,
      abort: noop,
      hasPendingMessages: () => false,
      shutdown: noop,
      getContextUsage: noop,
      compact: noop,
      getSystemPrompt: () => "Git Checkpoints lifecycle test",
    },
  );
  const notCancelled = async () => ({ cancelled: false });
  runner.bindCommandContext({
    waitForIdle: async () => undefined,
    newSession: notCancelled,
    fork: notCancelled,
    navigateTree: notCancelled,
    switchSession: notCancelled,
    reload: async () => undefined,
  });

  const notifications: string[] = [];
  const harness: GitCheckpointsHarness = {
    cwd,
    failNextUndoAppend: () => {
      failNextUndoAppend = true;
    },
    notifications,
    runner,
    sessionManager,
    selectChoice: undefined,
  };
  if (hasUI) {
    runner.setUIContext(
      {
        ...runner.getUIContext(),
        notify: (message) => notifications.push(message),
        select: async () => harness.selectChoice,
        confirm: async () => true,
      },
      "rpc",
    );
  }
  await runner.emit({ type: "session_start", reason: "startup" } satisfies SessionStartEvent);
  return harness;
}

async function seedTwoSteps(harness: GitCheckpointsHarness) {
  await writeFile(resolve(harness.cwd, "code.txt"), "one\n");
  const runStep = async (turnIndex: number, content: string) => {
    harness.sessionManager.appendMessage({
      role: "user",
      content: `u${turnIndex}`,
      timestamp: Date.now(),
    });
    await harness.runner.emit({
      type: "turn_start",
      turnIndex,
      timestamp: Date.now(),
    } satisfies TurnStartEvent);
    await writeFile(resolve(harness.cwd, "code.txt"), content);
    const message = assistantMessage(`step ${turnIndex}`);
    const assistantId = harness.sessionManager.appendMessage(message);
    await harness.runner.emitBoundary(
      {
        type: "turn_end",
        turnIndex,
        message,
        toolResults: [],
        messageEntryId: assistantId,
        toolResultEntryIds: [],
        outcome: "completed",
      } satisfies Omit<TurnEndEvent, "entries" | "continue" | "context">,
      () => ({
        contextEntries: [],
        contextMessages: [],
        llmMessages: [],
        pendingMessages: [],
        canContinue: false,
      }),
    );
    const endEntryId = harness.sessionManager.getLeafId();
    if (endEntryId === null) throw new Error("Expected a Model Step end entry");
    return { assistantId, endEntryId };
  };
  const first = await runStep(0, "two\n");
  const second = await runStep(1, "three\n");
  return { first, second };
}

function beforeTreeEvent(oldLeafId: string, targetId: string): SessionBeforeTreeEvent {
  return {
    type: "session_before_tree",
    preparation: {
      targetId,
      oldLeafId,
      commonAncestorId: null,
      entriesToSummarize: [],
      userWantsSummary: false,
    },
    signal: new AbortController().signal,
  };
}

afterEach(async () => {
  await Promise.all(
    temporaryDirectories
      .splice(0)
      .map((directory) => rm(directory, { force: true, recursive: true })),
  );
});

describe("Pi Git Checkpoints lifecycle", () => {
  test("captures Model Steps, restores only after tree navigation, and supports one-level undo across reload", async () => {
    const harness = await createHarness();
    const { first, second } = await seedTwoSteps(harness);

    harness.selectChoice = "Restore code and navigate";
    expect(
      await harness.runner.emit(beforeTreeEvent(second.endEntryId, first.assistantId)),
    ).toBeUndefined();
    expect(await readFile(resolve(harness.cwd, "code.txt"), "utf8")).toBe("three\n");

    harness.sessionManager.branch(first.assistantId);
    await harness.runner.emit({
      type: "session_tree",
      oldLeafId: second.endEntryId,
      newLeafId: first.assistantId,
    } satisfies SessionTreeEvent);
    expect(await readFile(resolve(harness.cwd, "code.txt"), "utf8")).toBe("two\n");

    await harness.runner.emit({
      type: "session_shutdown",
      reason: "reload",
    } satisfies SessionShutdownEvent);
    await harness.runner.emit({
      type: "session_start",
      reason: "reload",
    } satisfies SessionStartEvent);

    const command = harness.runner.getCommand("checkpoint");
    if (!command) throw new Error("Expected /checkpoint command");
    harness.failNextUndoAppend();
    await command.handler("undo", harness.runner.createCommandContext());
    expect(await readFile(resolve(harness.cwd, "code.txt"), "utf8")).toBe("three\n");
    await command.handler("undo", harness.runner.createCommandContext());
    expect(harness.notifications).toEqual(
      expect.arrayContaining([
        expect.stringContaining("undo restored 1 path(s)"),
        expect.stringContaining("undo unavailable"),
      ]),
    );
  });

  test("skips Restore when an approved path changes before session_tree or without UI", async () => {
    const interactive = await createHarness(true);
    const steps = await seedTwoSteps(interactive);
    interactive.selectChoice = "Restore code and navigate";
    await interactive.runner.emit(
      beforeTreeEvent(steps.second.endEntryId, steps.first.assistantId),
    );
    await writeFile(resolve(interactive.cwd, "code.txt"), "external\n");
    interactive.sessionManager.branch(steps.first.assistantId);
    await interactive.runner.emit({
      type: "session_tree",
      oldLeafId: steps.second.endEntryId,
      newLeafId: steps.first.assistantId,
    } satisfies SessionTreeEvent);
    expect(await readFile(resolve(interactive.cwd, "code.txt"), "utf8")).toBe("external\n");
    expect(interactive.notifications).toContainEqual(
      expect.stringContaining("approved paths changed"),
    );

    const headless = await createHarness(false);
    const headlessSteps = await seedTwoSteps(headless);
    await headless.runner.emit(
      beforeTreeEvent(headlessSteps.second.endEntryId, headlessSteps.first.assistantId),
    );
    headless.sessionManager.branch(headlessSteps.first.assistantId);
    await headless.runner.emit({
      type: "session_tree",
      oldLeafId: headlessSteps.second.endEntryId,
      newLeafId: headlessSteps.first.assistantId,
    } satisfies SessionTreeEvent);
    expect(await readFile(resolve(headless.cwd, "code.txt"), "utf8")).toBe("three\n");
  });
});
