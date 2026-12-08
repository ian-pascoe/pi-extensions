import { readFile, readdir, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import { getModel } from "@earendil-works/pi-ai/compat";
import {
  type AgentSession,
  createAgentSession,
  initTheme,
  type ToolResultEvent,
  type TurnEndEvent,
} from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, test, vi } from "vite-plus/test";
import { expectClickToggles, keybindingHints } from "@ian-pascoe/pi-utils/ui-testing";
import { POST_EDIT_DIAGNOSTICS_ENTRY_TYPE } from "../src/lsp-post-edit-diagnostics-rendering.js";
import { LspWorkspaceEditStore } from "../src/lsp-workspace-edit.js";
import {
  LSP_OPERATION_NAMES,
  type LspWorkspaceEditPreviewRecord,
} from "../src/lsp-tool-contract.js";
import {
  createExtensionHarness,
  removeHarnessDirectories,
  resetSharedServerInstancePool,
  shutdownExtension,
  startExtension,
} from "./extension-harness.js";
import { toToolContext } from "./tool-context.js";

const agentSessions: AgentSession[] = [];
const fakeServerPath = fileURLToPath(new URL("fixtures/fake-lsp-server.mjs", import.meta.url));

const typescriptSettings = {
  lsp: {
    servers: {
      typescript: {
        command: "missing-lsp-test-server",
        languages: [{ extensions: [".ts"], languageId: "typescript" }],
      },
    },
  },
};

function completedAssistantMessage(): AssistantMessage {
  return {
    role: "assistant",
    content: [{ type: "text", text: "Applied changes" }],
    api: "openai-responses",
    provider: "openai",
    model: "test-model",
    usage: {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason: "stop",
    timestamp: Date.now(),
  };
}

async function piLspSessionDirectories(sessionDirectory: string): Promise<string[]> {
  return (await readdir(sessionDirectory)).filter((entry) => entry.startsWith("pi-lsp-"));
}

afterEach(async () => {
  vi.unstubAllEnvs();
  for (const session of agentSessions.splice(0)) {
    try {
      await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
    } finally {
      session.dispose();
    }
  }
  const leftOver = resetSharedServerInstancePool();
  await removeHarnessDirectories();
  expect(leftOver).toBe(0);
});

describe("Pi LSP extension lifecycle", () => {
  test("persists explicit session toggles and rolls them back across branch, fork, resume, and new", async () => {
    const harness = await createExtensionHarness(false, typescriptSettings);
    const before = harness.sessionManager.appendMessage(completedAssistantMessage());
    await startExtension(harness);
    const command = harness.runner.getCommand("lsp");
    if (command === undefined) throw new Error("Expected /lsp command");
    const statusText = async () => {
      const tool = harness.runner.getToolDefinition("lsp_status");
      if (tool === undefined) throw new Error("Expected LSP status tool");
      const result = await tool.execute(
        "status",
        {},
        undefined,
        undefined,
        toToolContext(harness.runner.createContext()),
      );
      return result.content[0]?.type === "text" ? result.content[0].text : "";
    };

    await command.handler("disable typescript", harness.runner.createCommandContext());
    const disabledLeaf = harness.sessionManager.getLeafId();
    expect(await statusText()).toContain("disabled");

    await harness.runner.emit({ type: "session_start", reason: "reload" });
    expect(await statusText()).toContain("disabled");

    harness.sessionManager.branch(before);
    await harness.runner.emit({
      type: "session_tree",
      newLeafId: before,
      oldLeafId: disabledLeaf,
      fromExtension: false,
    });
    expect(await statusText()).not.toContain("disabled");

    if (disabledLeaf === null) throw new Error("Expected disabled entry");
    const forkFile = harness.sessionManager.createBranchedSession(disabledLeaf);
    if (forkFile === undefined) throw new Error("Expected saved fork");
    await harness.runner.emit({
      type: "session_start",
      reason: "fork",
      previousSessionFile: forkFile,
    });
    expect(await statusText()).toContain("disabled");

    harness.sessionManager.newSession();
    await harness.runner.emit({
      type: "session_start",
      reason: "new",
      previousSessionFile: forkFile,
    });
    expect(await statusText()).not.toContain("disabled");
    await shutdownExtension(harness);
  });

  test("keeps lsp usable across AgentSession startup, reload, and shutdown", async () => {
    const harness = await createExtensionHarness(false, {}, false);
    const model = getModel("anthropic", "claude-sonnet-4-5");
    if (model === undefined) throw new Error("Pi LSP extension test: missing pinned model");
    const session = (
      await createAgentSession({
        cwd: harness.sessionManager.getCwd(),
        agentDir: harness.agentDirectory,
        model,
        resourceLoader: harness.resourceLoader,
        sessionManager: harness.sessionManager,
        settingsManager: harness.settingsManager,
      })
    ).session;
    agentSessions.push(session);
    const errors: unknown[] = [];
    await session.bindExtensions({
      mode: "rpc",
      uiContext: session.extensionRunner.getUIContext(),
      onError: (error) => errors.push(error),
    });
    expect(errors).toEqual([]);
    const firstDirectories = await piLspSessionDirectories(harness.sessionDirectory);
    expect(firstDirectories).toHaveLength(1);

    let readyBeforeStart = false;
    await session.reload({
      beforeSessionStart: () => {
        const definition = session.getToolDefinition("lsp_status");
        readyBeforeStart =
          definition !== undefined &&
          definition.renderCall !== undefined &&
          definition.renderResult !== undefined;
      },
    });

    expect(readyBeforeStart).toBe(true);
    expect(errors).toEqual([]);
    const reloadedDirectories = await piLspSessionDirectories(harness.sessionDirectory);
    expect(reloadedDirectories).toHaveLength(1);
    expect(reloadedDirectories).not.toEqual(firstDirectories);
    await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
    expect(await piLspSessionDirectories(harness.sessionDirectory)).toEqual([]);
  });

  test("replays active-branch previews, ignores off-branch/foreign/applied ones, augments writes, and spills", async () => {
    const harness = await createExtensionHarness(false, {
      lsp: {
        timeouts: { diagnosticsMs: 1_000, initializeMs: 5_000, shutdownMs: 1_000 },
        servers: {
          fake: {
            command: process.execPath,
            args: [fakeServerPath],
            languages: [{ extensions: [".ts"], languageId: "typescript" }],
          },
        },
      },
    });
    const filePath = resolve(harness.sessionManager.getCwd(), "source.ts");
    await writeFile(filePath, "before\n");
    const baseEntryId = harness.sessionManager.appendMessage({
      role: "user",
      content: "prepare edits",
      timestamp: Date.now(),
    });
    const ids = [
      "off-branch-preview",
      "legacy-active-preview",
      "applied-preview",
      "current-preview",
      "foreign-preview",
    ];
    const previews = new LspWorkspaceEditStore({
      createPreviewId: () => ids.shift() ?? "unexpected-preview",
    });
    const workspaceEdit = {
      changes: {
        [pathToFileURL(filePath).href]: [
          {
            newText: "after",
            range: { start: { line: 0, character: 0 }, end: { line: 0, character: 6 } },
          },
        ],
      },
    };
    const appendPreview = (toolName: string, preview: LspWorkspaceEditPreviewRecord) => {
      harness.sessionManager.appendMessage({
        role: "toolResult",
        toolCallId: `${preview.preview_id}-call`,
        toolName,
        content: [{ type: "text", text: `Workspace Edit Preview ${preview.preview_id}` }],
        details: {
          kind: "workspace_edit_preview",
          preview_id: preview.preview_id,
          operation: "rename",
          summary: preview.summary,
          mutation_manifest: [{ operation: "modify", path: filePath }],
          preview_record: preview,
          state: "available",
        },
        isError: false,
        timestamp: Date.now(),
      });
    };

    const offBranchPreview = await previews.createPreview({
      edit: workspaceEdit,
      serverId: "typescript",
    });
    appendPreview("lsp", offBranchPreview);
    harness.sessionManager.branch(baseEntryId);

    const legacyActive = await previews.createPreview({
      edit: workspaceEdit,
      serverId: "typescript",
    });
    appendPreview("lsp", legacyActive);

    const appliedPreview = await previews.createPreview({
      edit: workspaceEdit,
      serverId: "typescript",
    });
    appendPreview("lsp_rename", appliedPreview);
    harness.sessionManager.appendMessage({
      role: "toolResult",
      toolCallId: "apply-call",
      toolName: "lsp_apply",
      content: [{ type: "text", text: "applied" }],
      details: {
        kind: "workspace_edit_apply",
        preview_id: appliedPreview.preview_id,
        mutation_manifest: [{ operation: "modify", path: filePath }],
        changed_paths: [filePath],
        state: "applied",
      },
      isError: false,
      timestamp: Date.now(),
    });

    const currentPreview = await previews.createPreview({
      edit: workspaceEdit,
      serverId: "typescript",
    });
    appendPreview("lsp_rename", currentPreview);

    const foreignPreview = await previews.createPreview({
      edit: workspaceEdit,
      serverId: "typescript",
    });
    appendPreview("not_lsp", foreignPreview);

    expect(harness.runner.getAllRegisteredTools().map(({ definition }) => definition.name)).toEqual(
      LSP_OPERATION_NAMES.map((operation) => `lsp_${operation}`),
    );
    await startExtension(harness);

    const applyTool = harness.runner.getToolDefinition("lsp_apply");
    const prepareArguments = applyTool?.prepareArguments;
    if (applyTool === undefined || prepareArguments === undefined) {
      throw new Error("Expected lsp_apply argument preparation");
    }
    expect(prepareArguments({ preview_id: currentPreview.preview_id })).toEqual({
      preview_id: currentPreview.preview_id,
      mutation_manifest: [{ operation: "modify", path: filePath }],
    });
    for (const preview of [offBranchPreview, foreignPreview]) {
      expect(() => prepareArguments({ preview_id: preview.preview_id })).toThrow("not found");
    }
    expect(() => prepareArguments({ preview_id: appliedPreview.preview_id })).toThrow(
      "already applied",
    );

    const legacyApply = await applyTool.execute(
      "legacy-preview-apply",
      prepareArguments({ preview_id: legacyActive.preview_id }),
      undefined,
      undefined,
      toToolContext(harness.runner.createContext()),
    );
    expect(legacyApply.details).toMatchObject({ state: "applied" });
    expect(await readFile(filePath, "utf8")).toBe("after\n");

    const changedFiles = Array.from(
      { length: 100 },
      (_, index) => `${index}-${"long-diagnostic-path-".repeat(30)}.ts`,
    );
    const spilled = await harness.runner.emitToolResult({
      type: "tool_result",
      toolCallId: "apply-patch-call",
      toolName: "apply_patch",
      input: {},
      content: [{ type: "text", text: "Applied patch" }],
      details: {
        status: "success",
        result: { changedFiles, createdFiles: [], deletedFiles: [], movedFiles: [], fuzz: 0 },
      },
      isError: false,
    } satisfies ToolResultEvent);
    expect(spilled?.content?.at(-1)).toMatchObject({
      type: "text",
      text: expect.stringContaining("complete Result Spill"),
    });

    await Promise.all([shutdownExtension(harness), shutdownExtension(harness)]);
    expect(await piLspSessionDirectories(harness.sessionDirectory)).toEqual([]);
  });

  test("appends one model-invisible diagnostics entry after a tool batch with findings", async () => {
    const harness = await createExtensionHarness(false, {
      lsp: {
        timeouts: { diagnosticsMs: 1_000, initializeMs: 5_000, shutdownMs: 1_000 },
        servers: {
          fake: {
            command: process.execPath,
            args: [fakeServerPath],
            environment: { FAKE_DIAGNOSTICS: "one" },
            languages: [{ extensions: [".ts"], languageId: "typescript" }],
          },
          formattingOnly: {
            command: process.execPath,
            args: [fakeServerPath],
            environment: { FAKE_NO_PULL: "1", FAKE_PUSH: "none" },
            languages: [{ extensions: [".ts"], languageId: "typescript" }],
          },
        },
      },
    });
    await startExtension(harness);
    const filePath = resolve(harness.sessionManager.getCwd(), "source.ts");
    await writeFile(filePath, "const value: string = 1;\n");

    const originalDetails = { bytesWritten: 25 };
    const augmented = await harness.runner.emitToolResult({
      type: "tool_result",
      toolCallId: "write-with-diagnostic",
      toolName: "write",
      input: { path: filePath, content: "const value: string = 1;\n" },
      content: [{ type: "text", text: "Wrote source.ts" }],
      details: originalDetails,
      isError: false,
    } satisfies ToolResultEvent);
    expect(augmented?.details).toBe(originalDetails);
    expect(augmented?.content?.at(-1)).toMatchObject({
      type: "text",
      text: expect.stringContaining("fake diagnostic"),
    });
    expect(augmented?.content?.at(-1)).toMatchObject({
      text: expect.not.stringContaining("formattingOnly"),
    });

    const message = completedAssistantMessage();
    const boundary = await harness.runner.emitBoundary(
      {
        type: "turn_end",
        turnIndex: 0,
        message,
        toolResults: [],
        messageEntryId: harness.sessionManager.appendMessage(message),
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
    expect(boundary).toMatchObject({ entries: [], continue: false, valid: true });

    const entries = harness.sessionManager
      .getBranch()
      .filter(
        (entry) => entry.type === "custom" && entry.customType === POST_EDIT_DIAGNOSTICS_ENTRY_TYPE,
      );
    expect(entries).toHaveLength(1);
    const renderer = harness.runner.getEntryRenderer(POST_EDIT_DIAGNOSTICS_ENTRY_TYPE);
    const entry = entries[0];
    if (!renderer || entry?.type !== "custom") throw new Error("Expected a diagnostics entry");
    initTheme("dark");
    expectClickToggles(
      renderer,
      entry,
      { ...keybindingHints, expanded: false },
      harness.runner.getUIContext().theme,
    );
    await shutdownExtension(harness);
  });
});
