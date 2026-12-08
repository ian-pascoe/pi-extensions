import { mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { getModel } from "@earendil-works/pi-ai/compat";
import {
  type AgentSession,
  createAgentSession,
  DefaultResourceLoader,
  SessionManager,
  SettingsManager,
} from "@earendil-works/pi-coding-agent";
import { hasQueuedSteer, settleQueuedSteers } from "@ian-pascoe/pi-utils/queued-steer";
import { afterEach, describe, expect, test } from "vite-plus/test";
import { createPiDapExtension } from "../src/pi-dap-extension.js";
import { expectDapToolOutput } from "./dap-tool-output.js";
import { toToolContext } from "./tool-context.js";

const temporaryDirectories: string[] = [];
const agentSessions: AgentSession[] = [];

async function makeTemporaryDirectory(prefix: string): Promise<string> {
  const directory = await mkdtemp(resolve(tmpdir(), prefix));
  temporaryDirectories.push(directory);
  return directory;
}

async function createExtensionHarness() {
  const cwd = await makeTemporaryDirectory("pi-dap-extension-cwd-");
  const agentDirectory = await makeTemporaryDirectory("pi-dap-extension-agent-");
  const sessionDirectory = await makeTemporaryDirectory("pi-dap-extension-sessions-");
  await writeFile(resolve(agentDirectory, "settings.json"), "{}");

  const sessionManager = SessionManager.create(cwd, sessionDirectory);
  const settingsManager = SettingsManager.create(cwd, agentDirectory, { projectTrusted: false });
  const resourceLoader = new DefaultResourceLoader({
    cwd,
    agentDir: agentDirectory,
    settingsManager,
    extensionFactories: [
      {
        name: "pi-dap-lifecycle-test",
        factory: createPiDapExtension(() => agentDirectory),
      },
    ],
    noContextFiles: true,
    noPromptTemplates: true,
    noSkills: true,
    noThemes: true,
  });
  await resourceLoader.reload();
  expect(resourceLoader.getExtensions().errors).toEqual([]);

  const model = getModel("anthropic", "claude-sonnet-4-5");
  if (model === undefined) throw new Error("Pi DAP extension test: missing pinned model");
  const { session } = await createAgentSession({
    cwd,
    agentDir: agentDirectory,
    model,
    resourceLoader,
    sessionManager,
    settingsManager,
  });
  agentSessions.push(session);
  return { session, sessionDirectory };
}

async function piDapSessionDirectories(sessionDirectory: string): Promise<string[]> {
  return (await readdir(sessionDirectory)).filter((entry) => entry.startsWith("pi-dap-"));
}

afterEach(async () => {
  for (const session of agentSessions) {
    settleQueuedSteers(session.extensionRunner.createContext().sessionManager.getSessionId());
  }
  for (const session of agentSessions.splice(0)) {
    try {
      await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
    } finally {
      session.dispose();
    }
  }
  await Promise.all(
    temporaryDirectories
      .splice(0)
      .map((directory) => rm(directory, { force: true, recursive: true })),
  );
});

describe("Pi DAP extension lifecycle", () => {
  test("keeps DAP usable across startup, reload, and idempotent shutdown", async () => {
    const { session, sessionDirectory } = await createExtensionHarness();
    const errors: unknown[] = [];
    await session.bindExtensions({
      mode: "rpc",
      uiContext: session.extensionRunner.getUIContext(),
      onError: (error) => errors.push(error),
    });
    expect(errors).toEqual([]);

    const status = async () => {
      const tool = session.getToolDefinition("dap_status");
      if (tool === undefined) throw new Error("Expected DAP status tool");
      const result = await tool.execute(
        "status",
        {},
        undefined,
        undefined,
        toToolContext(session.extensionRunner.createContext()),
      );
      expectDapToolOutput("status", result);
      return result;
    };

    expect(await status()).toMatchObject({ details: { operation: "status", state: "idle" } });
    const firstDirectories = await piDapSessionDirectories(sessionDirectory);
    expect(firstDirectories).toHaveLength(1);

    await session.reload();
    expect(errors).toEqual([]);
    expect(await status()).toMatchObject({ details: { operation: "status", state: "idle" } });
    const reloadedDirectories = await piDapSessionDirectories(sessionDirectory);
    expect(reloadedDirectories).toHaveLength(1);
    expect(reloadedDirectories).not.toEqual(firstDirectories);

    await Promise.all([
      session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" }),
      session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" }),
    ]);
    expect(await piDapSessionDirectories(sessionDirectory)).toEqual([]);
  });

  test("tracks Queued Steers so execution waits can yield, ignoring follow-ups", async () => {
    const { session } = await createExtensionHarness();
    const sessionId = session.extensionRunner.createContext().sessionManager.getSessionId();

    await session.extensionRunner.emitInput("later", undefined, "interactive", "followUp");
    expect(hasQueuedSteer(sessionId)).toBe(false);
    await session.extensionRunner.emitInput("now", undefined, "interactive", "steer");
    expect(hasQueuedSteer(sessionId)).toBe(true);
    await session.extensionRunner.emit({ type: "agent_end", messages: [] });
    expect(hasQueuedSteer(sessionId)).toBe(false);
  });
});
