import { toToolContext } from "./tool-context.js";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  DefaultResourceLoader,
  ExtensionRunner,
  ModelRegistry,
  ModelRuntime,
  SessionManager,
} from "@earendil-works/pi-coding-agent";
import { raiseQueuedSteer, settleQueuedSteers } from "@ian-pascoe/pi-utils/queued-steer";
import { expectToolOutputMatches } from "@ian-pascoe/pi-utils/tool-testing";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { createCoordinatorToolSchemas } from "../src/minimal-subagents-tool-schemas.js";
import {
  createCoordinatorToolDefinitions,
  type CoordinatorToolDefinitionOptions,
  type CoordinatorToolOperations,
} from "../src/minimal-subagents-tools.js";
import type { WaitSteeredResult } from "../src/minimal-subagents-types.js";

type RecordingWait = ReturnType<typeof vi.fn<CoordinatorToolOperations["wait"]>>;

interface RecordingToolOptions extends CoordinatorToolDefinitionOptions {
  readonly recordedWait: RecordingWait;
}

function toolOptions(callerId: string, allowFanoutTools?: boolean): RecordingToolOptions {
  const recordedWait = vi.fn<CoordinatorToolOperations["wait"]>();
  const coordinator = {
    spawn: vi.fn<CoordinatorToolOperations["spawn"]>(),
    inspectStatus: vi.fn<CoordinatorToolOperations["inspectStatus"]>(() => ({
      root_id: "root",
      agents: [],
    })),
    previewActiveTurn: vi.fn<CoordinatorToolOperations["previewActiveTurn"]>(() => undefined),
    inspectActiveTurnTranscript: vi.fn<CoordinatorToolOperations["inspectActiveTurnTranscript"]>(
      () => undefined,
    ),
    sendAgentMessage: vi.fn<CoordinatorToolOperations["sendAgentMessage"]>(),
    wait: recordedWait,
    status: vi.fn<CoordinatorToolOperations["status"]>(() => ({ parent_id: callerId, agents: [] })),
    cancel: vi.fn<CoordinatorToolOperations["cancel"]>(),
    delete: vi.fn<CoordinatorToolOperations["delete"]>(),
    assertCurrentCaller: vi.fn<CoordinatorToolOperations["assertCurrentCaller"]>(),
  } satisfies CoordinatorToolOperations;
  const options: CoordinatorToolDefinitionOptions = {
    coordinator,
    callerId,
    schemas: createCoordinatorToolSchemas(["provider/model"]),
    captureCaller: vi.fn<CoordinatorToolDefinitionOptions["captureCaller"]>(),
  };
  if (allowFanoutTools !== undefined) options.allowFanoutTools = allowFanoutTools;
  return { ...options, recordedWait };
}

function requireTool(
  options: CoordinatorToolDefinitionOptions,
  toolName: string,
): ReturnType<typeof createCoordinatorToolDefinitions>[number] {
  const tool = createCoordinatorToolDefinitions(options).find(({ name }) => name === toolName);
  if (tool === undefined) throw new Error(`Expected coordinator tool definition: ${toolName}`);
  return tool;
}

async function createToolExecutionContext() {
  const cwd = process.cwd();
  const resourceLoader = new DefaultResourceLoader({
    cwd,
    agentDir: tmpdir(),
    noExtensions: true,
    noContextFiles: true,
    noPromptTemplates: true,
    noSkills: true,
    noThemes: true,
  });
  await resourceLoader.reload();
  const extensions = resourceLoader.getExtensions();
  const modelRuntime = await ModelRuntime.create({
    authPath: join(tmpdir(), "minimal-subagents-tools-auth.json"),
    modelsPath: null,
  });
  return toToolContext(
    new ExtensionRunner(
      extensions.extensions,
      extensions.runtime,
      cwd,
      SessionManager.inMemory(cwd),
      new ModelRegistry(modelRuntime),
    ).createContext(),
  );
}

describe("minimal subagents coordinator tools", () => {
  const sessionIds: string[] = [];
  afterEach(() => {
    for (const sessionId of sessionIds.splice(0)) settleQueuedSteers(sessionId);
  });

  it("checks the caller's session before executing coordinator tools", async () => {
    const options = toolOptions("child", true);
    const context = await createToolExecutionContext();
    vi.mocked(options.coordinator.assertCurrentCaller).mockImplementation(() => {
      throw new Error("Minimal subagents caller child: caller session is no longer current");
    });

    await expect(
      requireTool(options, "subagent").execute(
        "call",
        { task: "Go" },
        undefined,
        undefined,
        context,
      ),
    ).rejects.toThrow("caller session is no longer current");

    expect(options.coordinator.assertCurrentCaller).toHaveBeenCalledWith(
      "child",
      context.sessionManager.getSessionId(),
    );
    expect(options.coordinator.spawn).not.toHaveBeenCalled();
  });

  it("yields subagent_wait on a Queued Steer for the caller's session with declared output", async () => {
    const steered = {
      event: "steered",
      agent_id: "child",
      turn_id: "child:turn-1",
      state: "running",
      elapsed_ms: 60,
      latest_activity_at: "2026-01-01T00:00:00.000Z",
      total_tokens: 15,
      recent_activity_labels: ["tool call read"],
    } satisfies WaitSteeredResult;
    const options = toolOptions("root", true);
    options.recordedWait.mockImplementation(
      (_caller, _agent, _timeout, _signal, _turn, steerSignal) =>
        new Promise((resolve) => {
          if (steerSignal?.aborted) resolve(steered);
          else steerSignal?.addEventListener("abort", () => resolve(steered));
        }),
    );
    const context = await createToolExecutionContext();
    const sessionId = context.sessionManager.getSessionId();
    sessionIds.push(sessionId, "another-session");

    const waiting = requireTool(options, "subagent_wait").execute(
      "wait-call",
      { agent_id: "child" },
      undefined,
      undefined,
      context,
    );
    raiseQueuedSteer("another-session");
    raiseQueuedSteer(sessionId);

    const result = await waiting;
    expect(result.structuredContent).toEqual({
      ...steered,
      source_agent_id: "child",
      source_turn_id: "child:turn-1",
    });
    expectToolOutputMatches(requireTool(options, "subagent_wait"), result);
  });

  it("matches declared outputSchema for spawn, already-delivered wait, and error-bearing results", async () => {
    const options = toolOptions("root", true);
    const context = await createToolExecutionContext();

    const spawned = {
      agent_id: "child",
      turn_id: "child:turn-1",
      status: "running" as const,
      model: "provider/model",
      thinking_level: "medium" as const,
      tools: ["read"],
      delegation: "none" as const,
    };
    vi.mocked(options.coordinator.spawn).mockResolvedValue(spawned);
    const spawnResult = await requireTool(options, "subagent").execute(
      "spawn-call",
      { task: "Investigate" },
      undefined,
      undefined,
      context,
    );
    expect(spawnResult.structuredContent).toEqual(spawned);
    expectToolOutputMatches(requireTool(options, "subagent"), spawnResult);

    options.recordedWait.mockResolvedValue({
      event: "turn",
      agent_id: "child",
      turn_id: "child:turn-1",
      status: "completed",
      already_delivered: true,
    });
    const waitResult = await requireTool(options, "subagent_wait").execute(
      "wait-call",
      { agent_id: "child" },
      undefined,
      undefined,
      context,
    );
    expectToolOutputMatches(requireTool(options, "subagent_wait"), waitResult);

    const deletion = {
      agent_id: "child",
      recursive: true,
      deleted_agent_ids: ["child.leaf"],
      trashed_session_files: [],
      failures: [{ agent_id: "child", error: "disk full" }],
    };
    vi.mocked(options.coordinator.delete).mockResolvedValue(deletion);
    const deleteResult = await requireTool(options, "subagent_delete").execute(
      "delete-call",
      { agent_id: "child" },
      undefined,
      undefined,
      context,
    );
    expect(deleteResult).toMatchObject({ isError: true, structuredContent: deletion });
    expectToolOutputMatches(requireTool(options, "subagent_delete"), deleteResult);

    const failedDelivery = {
      agent_id: "child",
      message_id: "message-1",
      disposition: "failed" as const,
      error: "delivery failed",
    };
    vi.mocked(options.coordinator.sendAgentMessage).mockResolvedValue(failedDelivery);
    const messageResult = await requireTool(options, "agent_message").execute(
      "message-call",
      { agent_id: "child", message: "hello" },
      undefined,
      undefined,
      context,
    );
    expect(messageResult).toMatchObject({ isError: true, structuredContent: failedDelivery });
    expectToolOutputMatches(requireTool(options, "agent_message"), messageResult);
  });
});
