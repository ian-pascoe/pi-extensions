import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { Usage } from "@earendil-works/pi-ai";
import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import { describe, expect, it, vi } from "vite-plus/test";
import { MinimalSubagentsCoordinator } from "../src/minimal-subagents-coordinator.js";
import { findDeliveryEvidence } from "../src/minimal-subagents-sessions.js";
import {
  REGISTRY_ENTRY_TYPE,
  replayRegistryEntries,
  type RegistryEventV2,
} from "../src/minimal-subagents-registry.js";
import type {
  AgentSessionFactory,
  CallerSnapshot,
  ChildAgentRuntime,
  ChildAgentTranscriptSnapshot,
  CoordinatorDependencies,
  CoordinatorMessage,
  PersistedAgent,
  RootConversationEndpoint,
  RuntimeProfile,
  RuntimeTurnOutcome,
} from "../src/minimal-subagents-types.js";

function persistedAgent(
  agentId: string,
  parentId: string,
  delegation: "none" | "fanout" = "fanout",
): PersistedAgent {
  return {
    agent_id: agentId,
    friendly_id: agentId.split(".").at(-1)!,
    parent_id: parentId,
    created_at: "2026-01-01T00:00:00.000Z",
    spawn_entry_id: "entry",
    session_file: `/sessions/${agentId}.jsonl`,
    session_id: `session-${agentId}`,
    session_leaf_id: `leaf-${agentId}`,
    launch_contract: {
      session_context: "inherit",
      project_context: "inherit",
      model: "provider/model",
      thinking_level: "medium",
      tools: "read",
      ordinary_tools: ["read"],
      delegation,
    },
    capability_ceiling: ["read"],
    availability: "available",
    missing_dependencies: [],
    recent_messages: [],
  };
}

function childRuntime(
  outcome: RuntimeTurnOutcome = { status: "completed", output: "done" },
  runtimeProfile: RuntimeProfile | undefined = {
    model: "provider/model",
    thinking_level: "medium",
  },
) {
  return {
    sessionLeafId: "runtime-leaf",
    isRunning: false,
    runPrompt: vi.fn(async () => outcome),
    runMessage: vi.fn(async () => outcome),
    queueCoordinatorMessage: vi.fn<(message: CoordinatorMessage) => Promise<void>>(
      async () => undefined,
    ),
    abort: vi.fn<() => Promise<void>>(async () => undefined),
    dispose: vi.fn(),
    getRuntimeProfile: vi.fn<() => RuntimeProfile | undefined>(() => runtimeProfile),
    getActiveToolNames: vi.fn(() => ["exec_command", "apply_patch"]),
    snapshotCommittedMessages: vi.fn<() => AgentMessage[]>(() => []),
    snapshotActivityMessages: vi.fn<() => AgentMessage[]>(() => []),
    snapshotActivityTranscript: vi.fn<() => ChildAgentTranscriptSnapshot>(() => ({
      messages: [],
      toolDefinitions: [],
    })),
    hasDeliveryEvidence: vi.fn<
      (sourceAgentId: string, sourceTurnId: string, deliveryId?: string) => boolean
    >(() => false),
    getUsage: vi.fn<() => Usage | undefined>(() => undefined),
  } satisfies ChildAgentRuntime;
}

function coordinatorFixture(
  runtime = childRuntime(),
  automaticDeliveryGraceMs = 0,
  options: Pick<CoordinatorDependencies, "toolsets" | "modelRoles"> = {},
) {
  const registryEvents: RegistryEventV2[] = [];
  const sessions = {
    createIdentity: vi.fn<AgentSessionFactory["createIdentity"]>((agent) => ({
      sessionFile: `/sessions/${agent.agent_id}.jsonl`,
      sessionId: `session-${agent.agent_id}`,
      sessionLeafId: `leaf-${agent.agent_id}`,
    })),
    openRuntime: vi.fn<(agent: PersistedAgent) => Promise<ChildAgentRuntime>>(async () => runtime),
    hasDeliveryEvidence: vi.fn<NonNullable<AgentSessionFactory["hasDeliveryEvidence"]>>(
      () => false,
    ),
    readTranscript: vi.fn<NonNullable<AgentSessionFactory["readTranscript"]>>((agent) => {
      throw new Error(`Child Session Position unavailable for ${agent.agent_id}`);
    }),
    resolveLaunchMissingDependencies: vi.fn<(agent: PersistedAgent) => Promise<string[]>>(
      async () => [],
    ),
    resolveRestorationMissingDependencies: vi.fn<(agent: PersistedAgent) => Promise<string[]>>(
      async () => [],
    ),
    resolveThinkingLevel: vi.fn(
      (_model: string, thinking: CallerSnapshot["thinkingLevel"]) => thinking,
    ),
    modelSupportsImages: vi.fn(() => true),
    cloneSession: vi.fn(async (agent: PersistedAgent) => ({
      sessionFile: `/fork/${agent.agent_id}.jsonl`,
      sessionId: `fork-${agent.agent_id}`,
      sessionLeafId: `fork-leaf-${agent.agent_id}`,
    })),
    cloneForkSourceSession: vi.fn(async (agent: PersistedAgent) => ({
      sessionFile: `/fork/${agent.agent_id}.jsonl`,
      sessionId: `fork-${agent.agent_id}`,
      sessionLeafId: `fork-leaf-${agent.agent_id}`,
    })),
    adoptForkSessionOwnership: vi.fn(async (agent: PersistedAgent) => ({
      sessionFile: `/fork/${agent.agent_id}.jsonl`,
      sessionId: `fork-${agent.agent_id}`,
      sessionLeafId: `fork-leaf-${agent.agent_id}`,
    })),
    trashSession: vi.fn<(agent: PersistedAgent) => Promise<void>>(async () => undefined),
  } satisfies AgentSessionFactory;
  const queuedMessages: CoordinatorMessage[] = [];
  let rootIdle = true;
  const root = {
    queueCoordinatorMessage: vi.fn(async (message: CoordinatorMessage): Promise<void> => {
      queuedMessages.push(message);
    }),
    isIdle: vi.fn(() => rootIdle),
    hasDeliveryEvidence: vi.fn<
      (sourceAgentId: string, sourceTurnId: string, deliveryId?: string) => boolean
    >(() => false),
  } satisfies RootConversationEndpoint;
  const notify = vi.fn();
  const dependencies = {
    registry: {
      rootSessionId: "root-session",
      append: (event: RegistryEventV2) => registryEvents.push(event),
    },
    sessions,
    root,
    notify,
    maxSubagentDepth: 2,
    automaticDeliveryGraceMs,
    now: () => new Date("2026-01-01T00:00:00.000Z"),
    ...options,
  } satisfies CoordinatorDependencies;
  return {
    coordinator: new MinimalSubagentsCoordinator(dependencies),
    notify,
    root,
    sessions,
    registryEvents,
    queuedMessages,
    setRootIdle: (idle: boolean) => (rootIdle = idle),
  };
}

const caller: CallerSnapshot = {
  messages: [],
  model: "provider/model",
  thinkingLevel: "medium",
  ordinaryTools: ["read"],
  capabilityCeiling: ["read"],
  spawnEntryId: "entry",
};

const modelRoles = [
  { name: "explore", model: "provider/fast", thinkingLevel: "low" as const },
  { name: "plain", model: "provider/plain" },
];

describe("minimal subagents coordinator", () => {
  it("resolves a role, allows explicit model/thinking_level overrides, and replays the Launch Contract identically", async () => {
    const { coordinator, sessions, registryEvents } = coordinatorFixture(childRuntime(), 0, {
      modelRoles,
    });

    await expect(
      coordinator.spawn("root", { task: "Go", agent_id: "scout", role: "explore" }, caller),
    ).resolves.toMatchObject({ model: "provider/fast", thinking_level: "low" });
    expect(sessions.resolveThinkingLevel).toHaveBeenCalledWith("provider/fast", "low");
    await expect(
      coordinator.spawn(
        "root",
        {
          task: "Go",
          agent_id: "override",
          role: "explore",
          model: "provider/other",
          thinking_level: "high",
        },
        caller,
      ),
    ).resolves.toMatchObject({ model: "provider/other", thinking_level: "high" });
    await expect(
      coordinator.spawn("root", { task: "Go", agent_id: "plain", role: "plain" }, caller),
    ).resolves.toMatchObject({ model: "provider/plain", thinking_level: "medium" });
    await coordinator.spawn("root", { task: "Go", agent_id: "roleless" }, caller);

    const created = registryEvents.find((event) => event.event === "agent-created");
    const replayed = replayRegistryEntries(
      registryEvents.map((data) => ({ type: "custom", customType: REGISTRY_ENTRY_TYPE, data })),
      "root-session",
    );
    if (created?.event !== "agent-created") throw new Error("expected an agent-created event");
    expect(JSON.stringify(replayed.agents[0]?.launch_contract)).toBe(
      JSON.stringify(created.agent.launch_contract),
    );
    const contracts = registryEvents.flatMap((event) =>
      event.event === "agent-created" ? [event.agent.launch_contract] : [],
    );
    expect(contracts.map((contract) => contract.role)).toEqual([
      "explore",
      "explore",
      "plain",
      undefined,
    ]);
    expect("role" in contracts[3]!).toBe(false);
  });

  it("launches cumulative configured toolsets with concrete deduplicated extension tools", async () => {
    const { coordinator } = coordinatorFixture(childRuntime(), 0, {
      toolsets: {
        baseToolset: ["context_*"],
        readToolset: ["read", "@(grep|lsp)"],
        modifyToolset: ["{edit,write}", "lsp", "dap"],
      },
    });
    await coordinator.spawn(
      "root",
      { task: "Use configured tools", agent_id: "worker", tools: "modify" },
      {
        ...caller,
        capabilityCeiling: [
          "read",
          "grep",
          "bash",
          "edit",
          "write",
          "lsp",
          "dap",
          "context_history",
          "context_notes",
          "context_rollover",
        ],
      },
    );
    await coordinator.wait("root", "worker", 1_000);
    const expected = [
      "context_history",
      "context_notes",
      "context_rollover",
      "read",
      "grep",
      "lsp",
      "edit",
      "write",
      "dap",
    ];
    expect(coordinator.status("root", "worker")).toMatchObject({
      agent: {
        launch_contract: { tools: "modify", ordinary_tools: expected },
        capability_ceiling: expected,
      },
    });
    await coordinator.shutdown();
  });

  it("warns and skips configured tools outside a restored parent's ceiling without weakening explicit requests", async () => {
    const { coordinator, notify } = coordinatorFixture(childRuntime(), 0, {
      toolsets: {
        baseToolset: ["context_*", "agent_message"],
        readToolset: ["read"],
        modifyToolset: ["write", "missing_plugin"],
      },
    });
    await coordinator.restore({
      agents: [persistedAgent("parent", "root")],
      tombstones: [],
      deliveries: [],
    });
    const parentCaller = coordinator.snapshotChildCaller("parent", "entry");
    const spawned = await coordinator.spawn(
      "parent",
      { task: "Work with permitted tools", agent_id: "worker", tools: "modify" },
      parentCaller,
    );
    expect(spawned).toMatchObject({ tools: ["read"] });
    expect(spawned.warnings).toHaveLength(4);
    expect(spawned.warnings?.[0]).toContain('"context_*" matched no permitted ordinary tools');
    await coordinator.wait("parent", "parent.worker", 1_000);
    expect(coordinator.status("parent", "parent.worker")).toMatchObject({
      agent: { launch_contract: { ordinary_tools: ["read"] }, capability_ceiling: ["read"] },
    });
    expect(notify).toHaveBeenCalledWith({
      type: "tool-warning",
      agentId: "parent.worker",
      message: expect.stringMatching(
        /context_\*[\s\S]*agent_message[\s\S]*write[\s\S]*missing_plugin/,
      ),
    });
    for (const tool of ["write", "context_*", "agent_message"]) {
      await expect(
        coordinator.spawn(
          "parent",
          { task: "Must not expand explicit requests", agent_id: "denied", tools: [tool] },
          parentCaller,
        ),
      ).rejects.toThrow(
        /outside the caller's capability ceiling|coordinator tools are injected separately/,
      );
    }
    await coordinator.shutdown();
  });

  it("lets only the root inspect non-direct descendants and omits nested summaries", async () => {
    const { coordinator } = coordinatorFixture();
    await coordinator.restore({
      agents: [
        persistedAgent("parent", "root"),
        persistedAgent("parent.child", "parent"),
        persistedAgent("parent.child.leaf", "parent.child"),
      ],
      tombstones: [],
      deliveries: [],
    });
    expect(coordinator.status("root", "parent.child.leaf")).toMatchObject({
      agent: { agent_id: "parent.child.leaf" },
    });
    expect(() => coordinator.status("parent", "parent.child.leaf")).toThrow(
      "Minimal subagents status authorization denied: parent cannot target parent.child.leaf",
    );
    expect(() => coordinator.status("other", "parent")).toThrow(
      "Minimal subagents unknown agent: other",
    );
    const listed = coordinator.status("root");
    expect("agents" in listed && listed.agents[0]).toMatchObject({ child_count: 1 });
    expect("agents" in listed && listed.agents[0]).not.toHaveProperty("children");
    const detail = coordinator.status("root", "parent");
    expect("agent" in detail && detail.agent).not.toHaveProperty("children");
    const hierarchy = coordinator.inspectStatus();
    expect("agents" in hierarchy && hierarchy.agents[0]?.children).toHaveLength(1);
    await coordinator.shutdown();
  });

  it("supports abortable waits and recursive cancellation/deletion authorization", async () => {
    let finishPrompt!: (outcome: RuntimeTurnOutcome) => void;
    const runtime = childRuntime();
    runtime.runPrompt.mockImplementation(
      () => new Promise<RuntimeTurnOutcome>((resolve) => (finishPrompt = resolve)),
    );
    runtime.abort.mockImplementation(async (): Promise<void> => {
      finishPrompt({ status: "cancelled", output: "" });
    });
    const { coordinator, sessions } = coordinatorFixture(runtime);
    await coordinator.spawn("root", { task: "Wait", agent_id: "worker" }, caller);
    const abortController = new AbortController();
    const waiting = coordinator.wait("root", "worker", undefined, abortController.signal);
    abortController.abort();
    await expect(waiting).rejects.toThrow("Minimal subagents wait cancelled for worker");
    expect(await coordinator.cancel("root", "worker", true)).toMatchObject({
      affected_agent_ids: ["worker"],
    });
    expect((await coordinator.delete("root", "worker", true)).deleted_agent_ids).toEqual([
      "worker",
    ]);
    expect(sessions.trashSession).toHaveBeenCalledWith(
      expect.objectContaining({ agent_id: "worker", session_file: "/sessions/worker.jsonl" }),
    );
  });

  it("allows fanout only within the configured depth and denies non-fanout callers", async () => {
    const { coordinator } = coordinatorFixture();
    await coordinator.restore({
      agents: [persistedAgent("parent", "root", "fanout")],
      tombstones: [],
      deliveries: [],
    });
    const nested = await coordinator.spawn("parent", { task: "Nested", agent_id: "child" }, caller);
    await coordinator.wait("parent", "parent.child", 1_000);
    expect(nested.agent_id).toBe("parent.child");
    await expect(
      coordinator.spawn("parent.child", { task: "Too deep", agent_id: "grandchild" }, caller),
    ).rejects.toThrow("Minimal subagents maximum delegation depth reached");

    const denied = coordinatorFixture();
    await denied.coordinator.restore({
      agents: [persistedAgent("ordinary", "root", "none")],
      tombstones: [],
      deliveries: [],
    });
    await expect(
      denied.coordinator.spawn("ordinary", { task: "Not authorized", agent_id: "child" }, caller),
    ).rejects.toThrow("Minimal subagents delegation denied");
  });

  it("does not re-mark a Coordination Message after synchronous evidence settlement", async () => {
    const runtime = childRuntime();
    Object.defineProperty(runtime, "isRunning", { value: true });
    const fixture = coordinatorFixture(runtime);
    await fixture.coordinator.restore({
      agents: [persistedAgent("source", "root"), persistedAgent("sibling", "root")],
      tombstones: [],
      deliveries: [],
    });
    let deliveredId: string | undefined;
    runtime.queueCoordinatorMessage.mockImplementation(async (message) => {
      deliveredId = message.details.delivery_id;
      await fixture.coordinator.reconcileDeliveries();
    });
    runtime.hasDeliveryEvidence.mockImplementation(
      (_sourceAgentId, _sourceTurnId, deliveryId) => deliveryId === deliveredId,
    );

    await fixture.coordinator.sendAgentMessage(
      "source",
      { agent_id: "sibling", message: "settle synchronously" },
      "source:turn",
    );

    expect(fixture.coordinator.snapshot().coordination_deliveries).toEqual([]);
    expect(fixture.registryEvents).toContainEqual(
      expect.objectContaining({
        version: 2,
        event: "agent-message-recorded",
        recorded_at: "2026-01-01T00:00:00.000Z",
      }),
    );
    await fixture.coordinator.reconcileDeliveries(true);
    expect(runtime.queueCoordinatorMessage).toHaveBeenCalledOnce();
  });

  it("returns a direct child message through an active wait before the terminal result", async () => {
    let finishPrompt!: (outcome: RuntimeTurnOutcome) => void;
    const runtime = childRuntime();
    runtime.runPrompt.mockImplementation(
      () => new Promise<RuntimeTurnOutcome>((resolve) => (finishPrompt = resolve)),
    );
    const { coordinator, root } = coordinatorFixture(runtime);
    const spawned = await coordinator.spawn(
      "root",
      { task: "Ask for context", agent_id: "worker" },
      caller,
    );
    const terminalOrMessage = coordinator.wait("root", "worker", 1_000);

    await expect(
      coordinator.sendAgentMessage(
        "worker",
        { message: "Please provide the session paths" },
        spawned.turn_id,
      ),
    ).resolves.toMatchObject({
      agent_id: "root",
      disposition: "delivered-via-wait",
      message_id: expect.any(String),
    });
    await expect(terminalOrMessage).resolves.toMatchObject({
      event: "message",
      agent_id: "worker",
      turn_id: spawned.turn_id,
      message: "Please provide the session paths",
    });
    expect(root.queueCoordinatorMessage).not.toHaveBeenCalled();

    const terminal = coordinator.wait("root", "worker", 1_000);
    finishPrompt({ status: "completed", output: "Reviewed the sessions" });
    await expect(terminal).resolves.toMatchObject({
      event: "turn",
      status: "completed",
      output: "Reviewed the sessions",
    });
    expect(root.queueCoordinatorMessage).not.toHaveBeenCalled();
  });

  it("settles Coordination Messages an already-delivered wait drains by their delivery IDs", async () => {
    let finishPrompt!: (outcome: RuntimeTurnOutcome) => void;
    const runtime = childRuntime();
    runtime.runPrompt.mockImplementation(
      () => new Promise<RuntimeTurnOutcome>((resolve) => (finishPrompt = resolve)),
    );
    const { coordinator, root, notify, queuedMessages, registryEvents } = coordinatorFixture(
      runtime,
      0,
    );
    const spawned = await coordinator.spawn(
      "root",
      { task: "Report progress", agent_id: "worker" },
      caller,
    );
    // The progress message's automatic delivery fails, so it is never handed.
    root.queueCoordinatorMessage.mockRejectedValueOnce(new Error("root queue unavailable"));
    await coordinator.sendAgentMessage("worker", { message: "progress 1" }, spawned.turn_id);
    await vi.waitFor(() =>
      expect(notify).toHaveBeenCalledWith(expect.objectContaining({ type: "failure" })),
    );
    finishPrompt({ status: "completed", output: "complete" });
    // Automatic fallback hands the result on its own.
    await vi.waitFor(() =>
      expect(queuedMessages).toEqual([
        expect.objectContaining({ customType: "minimal-subagents.result" }),
      ]),
    );

    const drained = await coordinator.wait("root", "worker", 1_000);
    expect(drained).toEqual({
      event: "turn",
      agent_id: "worker",
      turn_id: spawned.turn_id,
      status: "completed",
      already_delivered: true,
      delivery_pending: true,
      messages: [
        expect.objectContaining({
          event: "message",
          turn_id: spawned.turn_id,
          message: "progress 1",
          delivery_id: expect.any(String),
        }),
      ],
    });
    const deliveryId = "messages" in drained ? drained.messages?.[0]?.delivery_id : undefined;
    if (!deliveryId) throw new Error("Expected the drained message's delivery ID");
    // The root session now holds the wait's tool result, with the details subagent_wait reports.
    const entries: SessionEntry[] = [
      {
        type: "message",
        id: "already-delivered-result",
        parentId: null,
        timestamp: "2026-01-01T00:00:00.000Z",
        message: {
          role: "toolResult",
          toolCallId: "call-1",
          toolName: "subagent_wait",
          content: [{ type: "text", text: "already delivered" }],
          details: JSON.parse(
            JSON.stringify({
              ...drained,
              source_agent_id: drained.agent_id,
              source_turn_id: drained.turn_id,
            }),
          ),
          isError: false,
          timestamp: 1,
        },
      },
    ];
    root.hasDeliveryEvidence.mockImplementation((agentId, turnId, requestedDeliveryId) =>
      findDeliveryEvidence(entries, agentId, turnId, requestedDeliveryId),
    );
    await coordinator.reconcileDeliveries();

    // The drained message settles by its delivery ID; the result awaits its own Delivery Evidence.
    expect(registryEvents).toContainEqual(
      expect.objectContaining({ event: "coordination-delivery-settled", delivery_id: deliveryId }),
    );
    expect(coordinator.snapshot().coordination_deliveries ?? []).toEqual([]);
    expect(coordinator.snapshot().deliveries).toEqual([
      expect.objectContaining({ source_agent_id: "worker", source_turn_id: spawned.turn_id }),
    ]);
    // A later wait does not drain the message again.
    await expect(coordinator.wait("root", "worker", 1_000)).resolves.toEqual({
      event: "turn",
      agent_id: "worker",
      turn_id: spawned.turn_id,
      status: "completed",
      already_delivered: true,
      delivery_pending: true,
    });

    // Pi persists the queued result steer; replay then finds nothing left to deliver.
    const [resultMessage] = queuedMessages;
    if (!resultMessage) throw new Error("Expected the automatic result message");
    entries.push({
      type: "custom_message",
      id: "result-message",
      parentId: "already-delivered-result",
      timestamp: "2026-01-01T00:00:01.000Z",
      customType: resultMessage.customType,
      content: resultMessage.content,
      display: true,
      details: resultMessage.details,
    });
    await coordinator.reconcileDeliveries(true);
    await coordinator.waitForSettledOperations();
    expect(coordinator.snapshot().deliveries).toEqual([]);
    expect(queuedMessages).toHaveLength(1);
    expect(JSON.stringify(queuedMessages)).not.toContain("progress 1");
  });

  it("rejects old waiters and abandons old runtime completion on branch restore", async () => {
    let finishOldPrompt!: (outcome: RuntimeTurnOutcome) => void;
    const oldRuntime = childRuntime();
    Object.defineProperty(oldRuntime, "isRunning", { value: true });
    oldRuntime.runPrompt.mockImplementation(
      () => new Promise<RuntimeTurnOutcome>((resolve) => (finishOldPrompt = resolve)),
    );
    const fixture = coordinatorFixture(oldRuntime, 5);
    await fixture.coordinator.spawn(
      "root",
      { task: "Run on abandoned branch", agent_id: "worker" },
      caller,
    );
    await vi.waitFor(() => expect(oldRuntime.runPrompt).toHaveBeenCalledOnce());
    const oldWait = fixture.coordinator.wait("root", "worker", 1_000);

    await fixture.coordinator.restore({ agents: [], tombstones: [], deliveries: [] });
    await expect(oldWait).rejects.toThrow("session branch changed");
    expect(oldRuntime.abort).toHaveBeenCalledOnce();
    finishOldPrompt({ status: "completed", output: "must not leak" });
    await new Promise((resolve) => setTimeout(resolve, 20));

    expect(fixture.coordinator.snapshot().agents).toEqual([]);
    expect(fixture.root.queueCoordinatorMessage).not.toHaveBeenCalled();
  });

  it("persists eviction of only the oldest wait-only terminal result after 20 per source", async () => {
    let finishMessage!: (outcome: RuntimeTurnOutcome) => void;
    const runtime = childRuntime();
    runtime.runMessage.mockImplementation(
      () => new Promise<RuntimeTurnOutcome>((resolve) => (finishMessage = resolve)),
    );
    const fixture = coordinatorFixture(runtime);
    await fixture.coordinator.restore({
      agents: [persistedAgent("worker", "root")],
      tombstones: [],
      deliveries: [],
    });

    for (let index = 1; index <= 21; index++) {
      await fixture.coordinator.sendAgentMessage(
        "root",
        { agent_id: "worker", message: `request ${index}` },
        `root:turn-${index}`,
      );
      await vi.waitFor(() => expect(runtime.runMessage).toHaveBeenCalledTimes(index));
      const status = fixture.coordinator.inspectStatus("worker");
      const activeTurnId = "agent" in status ? status.agent.active_turn_id : undefined;
      if (!activeTurnId) throw new Error("worker turn did not start");
      const wait = fixture.coordinator.wait("root", "worker", 1_000, undefined, activeTurnId);
      finishMessage({ status: "completed", output: `result ${index}` });
      await wait;
    }

    const snapshot = fixture.coordinator.snapshot();
    expect(snapshot.deliveries).toHaveLength(20);
    expect(snapshot.coordination_deliveries).toHaveLength(21);
    expect(snapshot.deliveries.map((delivery) => delivery.result?.output)).not.toContain(
      "result 1",
    );
    expect(fixture.registryEvents).toContainEqual(
      expect.objectContaining({
        version: 2,
        event: "delivery-pruned",
        source_agent_id: "worker",
        reason: "retention-limit",
      }),
    );
  });

  it("restores unclaimed later messages and terminal results through automatic fallback", async () => {
    let finishPrompt!: (outcome: RuntimeTurnOutcome) => void;
    const runtime = childRuntime();
    runtime.runPrompt.mockImplementation(
      () => new Promise<RuntimeTurnOutcome>((resolve) => (finishPrompt = resolve)),
    );
    const source = coordinatorFixture(runtime, 200);
    const spawned = await source.coordinator.spawn(
      "root",
      { task: "Report through reload", agent_id: "worker" },
      caller,
    );
    const firstWait = source.coordinator.wait("root", "worker", 1_000);
    await source.coordinator.sendAgentMessage("worker", { message: "progress 1" }, spawned.turn_id);
    const first = await firstWait;
    if (first.event !== "message") throw new Error("expected the first wait event to be a message");
    expect(first).toMatchObject({ event: "message", message: "progress 1" });
    source.root.hasDeliveryEvidence.mockImplementation(
      (_agentId: string, _turnId: string, deliveryId?: string) => deliveryId === first.delivery_id,
    );
    await source.coordinator.reconcileDeliveries();
    await source.coordinator.sendAgentMessage("worker", { message: "progress 2" }, spawned.turn_id);
    await vi.waitFor(() => expect(runtime.runPrompt).toHaveBeenCalledOnce());
    finishPrompt({ status: "completed", output: "complete after reload" });
    await vi.waitFor(() =>
      expect(source.coordinator.inspectStatus("worker")).toMatchObject({
        agent: { state: "idle" },
      }),
    );

    const restored = coordinatorFixture(childRuntime(), 200);
    await restored.coordinator.restore(source.coordinator.snapshot());
    expect(restored.queuedMessages).toHaveLength(1);
    expect(restored.queuedMessages[0]).toMatchObject({
      customType: "minimal-subagents.result",
      content: expect.stringContaining("progress 2"),
      details: {
        source_agent_id: "worker",
        source_turn_id: spawned.turn_id,
        messages: [{ delivery_id: expect.any(String), message_id: expect.any(String) }],
      },
    });
    expect(restored.queuedMessages[0]?.content).toContain("complete after reload");
  });

  it("selects the oldest unclaimed retained turn by default and supports an exact turn ID", async () => {
    const fixture = coordinatorFixture(childRuntime(), 200);
    const agent = persistedAgent("worker", "root");
    agent.latest_result = {
      agent_id: "worker",
      turn_id: "worker:newest",
      status: "completed",
      output: "newest result",
    };
    const delivery = (turnId: string, sequence: number) => ({
      source_agent_id: "worker",
      source_turn_id: turnId,
      destination_agent_id: "root",
      // "wait" keeps restore from handing the results to the parent automatically. Production never
      // produces a "wait" delivery without a claim; it only stands in for a result that is still
      // inside the grace period or whose delivery failed.
      path: "wait" as const,
      settled: false,
      sequence,
      result: {
        agent_id: "worker",
        turn_id: turnId,
        status: "completed" as const,
        output: `${turnId} result`,
      },
    });
    await fixture.coordinator.restore({
      agents: [agent],
      tombstones: [],
      deliveries: [
        delivery("worker:claimed", 1),
        delivery("worker:older", 2),
        delivery("worker:newer", 3),
      ],
      wait_claimed_turns: ["worker\u0000worker:claimed"],
      next_delivery_sequence: 4,
    });

    await expect(fixture.coordinator.wait("root", "worker", 1_000)).resolves.toMatchObject({
      turn_id: "worker:older",
      output: "worker:older result",
    });
    await expect(
      fixture.coordinator.wait("root", "worker", 1_000, undefined, "worker:claimed"),
    ).resolves.toMatchObject({ turn_id: "worker:claimed", output: "worker:claimed result" });
    await expect(
      fixture.coordinator.wait("root", "worker", 1_000, undefined, "worker:newest"),
    ).resolves.toMatchObject({ turn_id: "worker:newest", output: "newest result" });
  });

  it("still delivers a result automatically after a wait on its turn timed out", async () => {
    let finishPrompt!: (outcome: RuntimeTurnOutcome) => void;
    const runtime = childRuntime();
    runtime.runPrompt.mockImplementation(
      () => new Promise<RuntimeTurnOutcome>((resolve) => (finishPrompt = resolve)),
    );
    const { coordinator, root, queuedMessages } = coordinatorFixture(runtime, 0);
    const spawned = await coordinator.spawn("root", { task: "Slow", agent_id: "worker" }, caller);
    const timedOut = await coordinator.wait("root", "worker", 1);
    expect(timedOut).toMatchObject({ event: "timeout", turn_id: spawned.turn_id });
    // The root session now holds the timeout's wait tool result, exactly as Pi appends it.
    const entries: SessionEntry[] = [
      {
        type: "message",
        id: "timeout-result",
        parentId: null,
        timestamp: "2026-01-01T00:00:00.000Z",
        message: {
          role: "toolResult",
          toolCallId: "call-1",
          toolName: "subagent_wait",
          content: [{ type: "text", text: "timeout" }],
          details: {
            event: "timeout",
            source_agent_id: timedOut.agent_id,
            source_turn_id: timedOut.turn_id,
          },
          isError: false,
          timestamp: 1,
        },
      },
    ];
    root.hasDeliveryEvidence.mockImplementation((agentId, turnId, deliveryId) =>
      findDeliveryEvidence(entries, agentId, turnId, deliveryId),
    );

    finishPrompt({ status: "completed", output: "late result" });

    await vi.waitFor(() => expect(queuedMessages).toHaveLength(1));
    expect(queuedMessages[0]).toMatchObject({
      customType: "minimal-subagents.result",
      content: expect.stringContaining("late result"),
    });
  });

  describe("steer yield", () => {
    it("ends a blocking wait with a steered event, claims nothing, and still delivers the result automatically", async () => {
      let finishPrompt!: (outcome: RuntimeTurnOutcome) => void;
      const runtime = childRuntime();
      runtime.runPrompt.mockImplementation(
        () => new Promise<RuntimeTurnOutcome>((resolve) => (finishPrompt = resolve)),
      );
      const { coordinator, queuedMessages } = coordinatorFixture(runtime, 0);
      const spawned = await coordinator.spawn("root", { task: "Slow", agent_id: "worker" }, caller);
      const steer = new AbortController();

      const waiting = coordinator.wait(
        "root",
        "worker",
        undefined,
        undefined,
        undefined,
        steer.signal,
      );
      steer.abort();

      const steered = await waiting;
      expect(steered).toMatchObject({
        event: "steered",
        agent_id: "worker",
        turn_id: spawned.turn_id,
        state: "running",
        recent_activity_labels: [],
      });
      expect(steered).not.toHaveProperty("timeout_ms");
      expect(runtime.abort).not.toHaveBeenCalled();
      // The waiter is gone: a later wait on the same turn is not a duplicate.
      const later = coordinator.wait("root", "worker", 1);
      await expect(later).resolves.toMatchObject({ event: "timeout" });

      finishPrompt({ status: "completed", output: "late result" });

      await vi.waitFor(() => expect(queuedMessages).toHaveLength(1));
      expect(queuedMessages[0]).toMatchObject({
        customType: "minimal-subagents.result",
        content: expect.stringContaining("late result"),
      });
    });

    it("rejects the real abort signal as a cancellation rather than steering", async () => {
      let finishPrompt!: (outcome: RuntimeTurnOutcome) => void;
      const runtime = childRuntime();
      runtime.runPrompt.mockImplementation(
        () => new Promise<RuntimeTurnOutcome>((resolve) => (finishPrompt = resolve)),
      );
      const { coordinator } = coordinatorFixture(runtime, 0);
      await coordinator.spawn("root", { task: "Slow", agent_id: "worker" }, caller);
      const cancelled = new AbortController();
      const steer = new AbortController();

      const waiting = coordinator.wait(
        "root",
        "worker",
        undefined,
        cancelled.signal,
        undefined,
        steer.signal,
      );
      cancelled.abort();
      steer.abort();

      await expect(waiting).rejects.toThrow(/wait cancelled/);
      finishPrompt({ status: "completed", output: "done" });
    });
  });

  it("targets the new turn after an automatically delivered result", async () => {
    const runtime = childRuntime();
    runtime.runMessage.mockImplementation(() => new Promise<RuntimeTurnOutcome>(() => undefined));
    const { coordinator, queuedMessages } = coordinatorFixture(runtime, 0);
    const first = await coordinator.spawn("root", { task: "First", agent_id: "worker" }, caller);
    // Nobody waits, so the result reaches the parent as an automatic custom message.
    await vi.waitFor(() => expect(queuedMessages).toHaveLength(1));
    expect(queuedMessages[0]).toMatchObject({
      customType: "minimal-subagents.result",
      details: { source_turn_id: first.turn_id },
    });
    const started = await coordinator.sendAgentMessage(
      "root",
      { agent_id: "worker", message: "Second" },
      "root:turn",
    );
    if (started.disposition !== "started-turn" || !started.turn_id) {
      throw new Error("expected agent_message to start a turn");
    }

    await expect(coordinator.wait("root", "worker", 1)).resolves.toMatchObject({
      event: "timeout",
      turn_id: started.turn_id,
    });
    await expect(
      coordinator.wait("root", "worker", 1_000, undefined, first.turn_id),
    ).resolves.toMatchObject({ event: "turn", turn_id: first.turn_id, output: "done" });
  });

  it("lets an idle terminal wait claim and suppress scheduled automatic delivery", async () => {
    const { coordinator, root } = coordinatorFixture(childRuntime(), 200);
    const spawned = await coordinator.spawn(
      "root",
      { task: "Complete", agent_id: "worker" },
      caller,
    );
    await vi.waitFor(() =>
      expect(coordinator.snapshot().deliveries).toContainEqual(
        expect.objectContaining({
          source_turn_id: spawned.turn_id,
          path: "message",
          settled: false,
        }),
      ),
    );

    await expect(coordinator.wait("root", "worker", 1_000)).resolves.toMatchObject({
      event: "turn",
      turn_id: spawned.turn_id,
      status: "completed",
    });
    await coordinator.waitForSettledOperations();

    expect(root.queueCoordinatorMessage).not.toHaveBeenCalled();
    expect(coordinator.snapshot().deliveries).toContainEqual(
      expect.objectContaining({
        source_turn_id: spawned.turn_id,
        path: "wait",
      }),
    );
  });

  it("recursively deletes descendants post-order and frees every deleted Agent ID for respawn", async () => {
    const { coordinator, sessions } = coordinatorFixture();
    await coordinator.restore({
      agents: [persistedAgent("team", "root"), persistedAgent("team.worker", "team")],
      tombstones: [],
      deliveries: [],
    });
    const result = await coordinator.delete("root", "team", true);
    expect(result.deleted_agent_ids).toEqual(["team.worker", "team"]);
    expect(sessions.trashSession.mock.calls.map(([agent]) => agent.session_file)).toEqual([
      "/sessions/team.worker.jsonl",
      "/sessions/team.jsonl",
    ]);
    expect(coordinator.snapshot()).toMatchObject({
      agents: [],
      tombstones: ["team.worker", "team"],
    });
    await coordinator.spawn(
      "root",
      { task: "Reuse", agent_id: "team", delegation: "fanout" },
      caller,
    );
    expect(coordinator.snapshot().tombstones).toEqual(["team.worker"]);
    await coordinator.spawn("team", { task: "Reuse", agent_id: "worker" }, caller);
    expect(coordinator.snapshot()).toMatchObject({
      agents: [{ agent_id: "team" }, { agent_id: "team.worker", parent_id: "team" }],
      tombstones: [],
    });
    await coordinator.shutdown();
  });

  it("does not start restored child work when shutdown overtakes runtime initialization", async () => {
    const runtime = childRuntime();
    const { coordinator, sessions } = coordinatorFixture(runtime);
    await coordinator.restore({
      agents: [persistedAgent("worker", "root")],
      tombstones: [],
      deliveries: [],
    });
    const opening = Promise.withResolvers<ChildAgentRuntime>();
    sessions.openRuntime.mockReturnValue(opening.promise);
    const message = coordinator.sendAgentMessage(
      "root",
      { agent_id: "worker", message: "resume" },
      "root:turn",
    );
    await vi.waitFor(() => expect(sessions.openRuntime).toHaveBeenCalledOnce());
    const shutdown = coordinator.shutdown();
    opening.resolve(runtime);
    await shutdown;
    await expect(message).resolves.toMatchObject({ disposition: "failed" });
    expect(runtime.runMessage).not.toHaveBeenCalled();
    expect(runtime.dispose).toHaveBeenCalledOnce();
  });

  it.each([true, false])(
    "reconciles cold-recipient delivery evidence (saved: %s)",
    async (saved) => {
      const runtime = childRuntime();
      const { coordinator, sessions } = coordinatorFixture(runtime);
      sessions.hasDeliveryEvidence.mockReturnValue(saved);
      const child = persistedAgent("team.child", "team");
      child.latest_result = {
        agent_id: child.agent_id,
        turn_id: "team.child:done",
        status: "completed",
        output: "child result",
      };
      await coordinator.restore({
        agents: [persistedAgent("team", "root"), child, persistedAgent("unrelated", "root")],
        tombstones: [],
        deliveries: [
          {
            source_agent_id: child.agent_id,
            source_turn_id: child.latest_result.turn_id,
            destination_agent_id: "team",
            path: "message",
            settled: false,
            sequence: 2,
            result: child.latest_result,
          },
        ],
        coordination_deliveries: [
          {
            delivery_id: "message:saved",
            destination_agent_id: "team",
            path: "message",
            settled: false,
            sequence: 1,
            message: {
              customType: "minimal-subagents.message",
              content: "resume coordination",
              details: {
                source_agent_id: "root",
                source_turn_id: "root:turn",
                destination_agent_id: "team",
                message_id: "saved",
                delivery_id: "message:saved",
              },
            },
          },
        ],
        next_delivery_sequence: 3,
      });
      await coordinator.waitForSettledOperations();
      expect(sessions.hasDeliveryEvidence).toHaveBeenCalledWith(
        expect.objectContaining({ agent_id: "team" }),
        "root",
        "root:turn",
        "message:saved",
      );
      if (saved) {
        expect(sessions.openRuntime).not.toHaveBeenCalled();
        expect(runtime.runMessage).not.toHaveBeenCalled();
        expect(coordinator.snapshot()).toMatchObject({
          deliveries: [],
          coordination_deliveries: [],
        });
      } else {
        expect(sessions.openRuntime).toHaveBeenCalledExactlyOnceWith(
          expect.objectContaining({ agent_id: "team" }),
        );
        expect(runtime.runMessage).toHaveBeenCalledTimes(2);
      }
      await coordinator.shutdown();
    },
  );

  it("restores interrupted, missing, clone-failed, and deferred runtime-failed agents as explicit states", async () => {
    const { coordinator, notify, sessions } = coordinatorFixture();
    const interrupted = persistedAgent("interrupted", "root");
    interrupted.active_turn_id = "interrupted:turn-active";
    interrupted.active_turn_started_at = "2026-01-01T00:00:00.000Z";
    const missing = persistedAgent("missing", "root");
    const cloneFailed = persistedAgent("clone-failed", "root");
    cloneFailed.clone_error = "fork disk full";
    const runtimeFailed = persistedAgent("runtime-failed", "root");
    sessions.resolveRestorationMissingDependencies.mockImplementation(
      async (agent: PersistedAgent) => (agent.agent_id === "missing" ? ["custom_tool"] : []),
    );
    sessions.openRuntime.mockImplementation(async (agent: PersistedAgent) => {
      if (agent.agent_id === "runtime-failed") throw new Error("session corrupt");
      return childRuntime();
    });

    await coordinator.restore({
      agents: [interrupted, missing, cloneFailed, runtimeFailed],
      tombstones: [],
      deliveries: [],
    });

    expect(coordinator.inspectStatus("interrupted")).toMatchObject({
      agent: {
        availability: "available",
        latest_result: { status: "interrupted", error: expect.stringContaining("process exited") },
      },
    });
    expect(coordinator.inspectStatus("missing")).toMatchObject({
      agent: {
        availability: "unavailable",
        missing_dependencies: ["custom_tool"],
        unavailable_reason: "Missing dependencies: custom_tool",
      },
    });
    expect(coordinator.inspectStatus("clone-failed")).toMatchObject({
      agent: { availability: "unavailable", unavailable_reason: "fork disk full" },
    });
    expect(sessions.openRuntime).not.toHaveBeenCalled();
    expect(coordinator.inspectStatus("runtime-failed")).toMatchObject({
      agent: { availability: "available" },
    });
    await expect(
      coordinator.sendAgentMessage(
        "root",
        { agent_id: "runtime-failed", message: "resume" },
        "root:resume",
      ),
    ).resolves.toMatchObject({
      disposition: "failed",
      error: expect.stringContaining("session corrupt"),
    });
    expect(coordinator.inspectStatus("runtime-failed")).toMatchObject({
      agent: { availability: "unavailable", unavailable_reason: "session corrupt" },
    });
    expect(notify.mock.calls.map(([notification]) => notification.type)).toEqual(
      expect.arrayContaining(["interruption", "restoration", "unavailable"]),
    );
  });

  it("prepares a fork by cancelling active root work and cloning its session", async () => {
    let finishPrompt!: (outcome: RuntimeTurnOutcome) => void;
    const runtime = childRuntime();
    runtime.runPrompt.mockImplementation(
      () => new Promise<RuntimeTurnOutcome>((resolve) => (finishPrompt = resolve)),
    );
    runtime.abort.mockImplementation(async (): Promise<void> => {
      finishPrompt({ status: "cancelled", output: "" });
    });
    const { coordinator } = coordinatorFixture(runtime);
    await coordinator.spawn("root", { task: "Long task", agent_id: "worker" }, caller);
    await vi.waitFor(() => expect(runtime.runPrompt).toHaveBeenCalledOnce());
    const snapshot = await coordinator.prepareFork("/root/source.jsonl");
    expect(runtime.abort).toHaveBeenCalledOnce();
    expect(snapshot.agents[0]).toMatchObject({
      agent_id: "worker",
      session_file: "/fork/worker.jsonl",
      session_id: "fork-worker",
      active_turn_id: undefined,
    });
    await expect(coordinator.cancel("root", "worker")).resolves.toMatchObject({
      affected_agent_ids: [],
      cancelled_turn_ids: [],
    });
  });

  it("creates failed-subtree placeholders without cloning descendants after an ancestor failure", async () => {
    const { coordinator, sessions } = coordinatorFixture();
    await coordinator.restore({
      agents: [persistedAgent("parent", "root"), persistedAgent("parent.child", "parent")],
      tombstones: [],
      deliveries: [],
    });
    sessions.cloneSession.mockImplementation(async (agent: PersistedAgent) => {
      if (agent.agent_id === "parent") throw new Error("disk full");
      return {
        sessionFile: `/fork/${agent.agent_id}.jsonl`,
        sessionId: `fork-${agent.agent_id}`,
        sessionLeafId: `fork-leaf-${agent.agent_id}`,
      };
    });
    const snapshot = await coordinator.prepareFork("/root/source.jsonl");
    expect(sessions.cloneSession).toHaveBeenCalledTimes(1);
    expect(snapshot.agents).toEqual([
      expect.objectContaining({
        agent_id: "parent",
        clone_error: "disk full",
        availability: "unavailable",
      }),
      expect.objectContaining({
        agent_id: "parent.child",
        clone_error: "Ancestor clone failed: parent",
        availability: "unavailable",
      }),
    ]);
  });
});

describe("reused Agent IDs", () => {
  it("opens the respawned Child Agent's own runtime while the deleted one is still opening", async () => {
    const oldRuntime = childRuntime();
    const newRuntime = childRuntime({ status: "completed", output: "fresh" });
    const { coordinator, sessions } = coordinatorFixture(oldRuntime);
    const opening = Promise.withResolvers<ChildAgentRuntime>();
    sessions.openRuntime.mockReturnValueOnce(opening.promise).mockResolvedValue(newRuntime);
    await coordinator.spawn("root", { task: "Old", agent_id: "worker" }, caller);
    await vi.waitFor(() => expect(sessions.openRuntime).toHaveBeenCalledOnce());
    await coordinator.delete("root", "worker");

    await coordinator.spawn("root", { task: "New", agent_id: "worker" }, caller);

    await expect(coordinator.wait("root", "worker", 1_000)).resolves.toMatchObject({
      event: "turn",
      status: "completed",
      output: "fresh",
    });
    opening.resolve(oldRuntime);
    await vi.waitFor(() => expect(oldRuntime.dispose).toHaveBeenCalled());
    expect(oldRuntime.runPrompt).not.toHaveBeenCalled();
    await coordinator.shutdown();
  });

  it("rejects a coordinator tool caller whose session no longer owns its Agent ID", async () => {
    const { coordinator, sessions } = coordinatorFixture();
    let identities = 0;
    sessions.createIdentity.mockImplementation((agent) => {
      identities++;
      return {
        sessionFile: `/sessions/${agent.agent_id}-${identities}.jsonl`,
        sessionId: `session-${agent.agent_id}-${identities}`,
        sessionLeafId: `leaf-${agent.agent_id}-${identities}`,
      };
    });
    await coordinator.spawn("root", { task: "Old", agent_id: "worker" }, caller);
    expect(() => coordinator.assertCurrentCaller("worker", "session-worker-1")).not.toThrow();
    await coordinator.delete("root", "worker");
    await coordinator.spawn("root", { task: "New", agent_id: "worker" }, caller);

    expect(() => coordinator.assertCurrentCaller("worker", "session-worker-1")).toThrow(
      "Minimal subagents caller worker: caller session is no longer current",
    );
    expect(() => coordinator.assertCurrentCaller("worker", "session-worker-2")).not.toThrow();
    expect(() => coordinator.assertCurrentCaller("root", "any-root-session")).not.toThrow();
    await coordinator.shutdown();
  });

  it("does not delete the agents a branch restore brings back during a deletion", async () => {
    const { coordinator, sessions, registryEvents } = coordinatorFixture();
    await coordinator.restore({
      agents: [persistedAgent("worker", "root")],
      tombstones: [],
      deliveries: [],
    });
    const trashing = Promise.withResolvers<void>();
    sessions.trashSession.mockReturnValueOnce(trashing.promise);
    const deletion = coordinator.delete("root", "worker");
    await vi.waitFor(() => expect(sessions.trashSession).toHaveBeenCalledOnce());

    await coordinator.restore({
      agents: [persistedAgent("worker", "root")],
      tombstones: [],
      deliveries: [],
    });
    trashing.resolve();

    await expect(deletion).resolves.toMatchObject({ deleted_agent_ids: [] });
    expect(coordinator.snapshot()).toMatchObject({
      agents: [{ agent_id: "worker" }],
      tombstones: [],
    });
    expect(registryEvents.some((event) => event.event === "agent-deleted")).toBe(false);
  });
});
