import type { JsonValue } from "@earendil-works/pi-ai";
import fc from "fast-check";
import { describe, expect, it } from "vite-plus/test";
import {
  createRegistryEvent,
  parseRegistryEvent,
  REGISTRY_ENTRY_TYPE,
  replayRegistryEntries,
  type RegistryReplayDiagnostic,
} from "../src/minimal-subagents-registry.js";
import type { PersistedAgent, PersistedDelivery } from "../src/minimal-subagents-types.js";

function persistedAgent(agentId = "child"): PersistedAgent {
  return {
    agent_id: agentId,
    friendly_id: agentId.split(".").at(-1) ?? agentId,
    parent_id: "root",
    created_at: "2026-01-01T00:00:00.000Z",
    spawn_entry_id: "entry-1",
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
    },
    capability_ceiling: ["read"],
    availability: "available",
    missing_dependencies: [],
    recent_messages: [],
  };
}

const completedResult = (agentId: string, turnId: string) => ({
  agent_id: agentId,
  turn_id: turnId,
  status: "completed" as const,
  output: "done",
});

const customEntry = <TData>(data: TData) => ({
  type: "custom",
  customType: REGISTRY_ENTRY_TYPE,
  data,
});

describe("minimal subagents registry", () => {
  it("replays agent, turn, delivery, and tombstone events for the owning root only", () => {
    const agent = persistedAgent();
    const delivery: PersistedDelivery = {
      source_agent_id: "child",
      source_turn_id: "child:turn-1",
      destination_agent_id: "root",
      path: "message",
      settled: false,
      sequence: 1,
      result: completedResult("child", "child:turn-1"),
    };
    const events = [
      createRegistryEvent("other-root", "agent-created", { agent: persistedAgent("ignored") }),
      createRegistryEvent("root-1", "agent-created", { agent }),
      createRegistryEvent("root-1", "turn-started", {
        agent_id: "child",
        turn_id: "child:turn-1",
        started_at: "2026-01-01T00:00:01.000Z",
      }),
      createRegistryEvent("root-1", "turn-settled", {
        result: completedResult("child", "child:turn-1"),
      }),
      createRegistryEvent("root-1", "delivery-pending", { delivery }),
      createRegistryEvent("root-1", "delivery-settled", {
        source_agent_id: "child",
        source_turn_id: "child:turn-1",
      }),
      createRegistryEvent("root-1", "agent-deleted", { agent_ids: ["child"] }),
    ].map(customEntry);

    expect(replayRegistryEntries(events, "root-1")).toEqual({
      agents: [],
      tombstones: ["child"],
      deliveries: [],
      next_delivery_sequence: 2,
    });
  });

  it("starts at the latest valid checkpoint and skips malformed events and checkpoints", () => {
    const entries = [
      customEntry(createRegistryEvent("root", "agent-created", { agent: persistedAgent("stale") })),
      customEntry(
        createRegistryEvent("root", "checkpoint", {
          snapshot: { agents: [persistedAgent("kept")], tombstones: [], deliveries: [] },
        }),
      ),
      customEntry({
        version: 1,
        root_session_id: "root",
        timestamp: "2026-01-01T00:00:00.000Z",
        event: "agent-created",
      }),
      customEntry({
        version: 1,
        root_session_id: "root",
        timestamp: "2026-01-01T00:00:01.000Z",
        event: "checkpoint",
        snapshot: { broken: true },
      }),
      customEntry(createRegistryEvent("root", "agent-created", { agent: persistedAgent("new") })),
    ];

    let invalidRecordCount = 0;
    const replayed = replayRegistryEntries(entries, "root", (diagnostics) => {
      invalidRecordCount = diagnostics.length;
    });
    expect(replayed.agents.map((agent) => agent.agent_id)).toEqual(["kept", "new"]);
    expect(invalidRecordCount).toBe(2);
  });

  it("migrates a V1 checkpoint with legacy unsequenced terminal retention", () => {
    const agent = persistedAgent();
    agent.latest_result = completedResult("child", "child:legacy");
    agent.availability = "unavailable";
    agent.clone_error = "legacy clone failed";
    agent.missing_dependencies = ["legacy clone failed"];
    agent.session_file = undefined;
    agent.session_id = undefined;
    agent.session_leaf_id = "legacy-orphan-leaf";
    const legacyCheckpoint = {
      version: 1,
      root_session_id: "root",
      timestamp: "2026-01-01T00:00:00.000Z",
      event: "checkpoint",
      snapshot: {
        agents: [agent],
        tombstones: [],
        deliveries: [
          {
            source_agent_id: "child",
            source_turn_id: "child:legacy",
            destination_agent_id: "root",
            path: "wait",
            settled: false,
          },
          {
            source_agent_id: "child",
            source_turn_id: "child:settled-legacy",
            destination_agent_id: "root",
            path: "message",
            settled: true,
          },
        ],
      },
    };

    expect(replayRegistryEntries([customEntry(legacyCheckpoint)], "root")).toMatchObject({
      agents: [{ agent_id: "child", session_leaf_id: undefined }],
      deliveries: [
        {
          source_agent_id: "child",
          source_turn_id: "child:legacy",
          sequence: 1,
        },
      ],
      next_delivery_sequence: 2,
    });
  });

  it("enforces persisted ordinary-tool ceilings and excludes coordinator tool names", () => {
    const baseEvent = createRegistryEvent("root", "checkpoint", {
      snapshot: { agents: [persistedAgent()], tombstones: [], deliveries: [] },
    });
    const poisoners: Array<(agent: PersistedAgent) => void> = [
      (agent) => {
        agent.launch_contract.ordinary_tools = ["read", "write"];
        agent.capability_ceiling = ["read"];
      },
      (agent) => {
        agent.launch_contract.ordinary_tools = ["read"];
        agent.capability_ceiling = ["read", "bash"];
      },
      (agent) => {
        agent.launch_contract.ordinary_tools = ["subagent"];
        agent.capability_ceiling = ["subagent"];
      },
      (agent) => {
        agent.capability_ceiling = ["read", "subagent"];
      },
      (agent) => {
        agent.launch_contract.tools = ["subagent"];
      },
    ];

    for (const poison of poisoners) {
      const event = structuredClone(baseEvent);
      poison(event.snapshot.agents[0]!);
      expect(parseRegistryEvent(event, "root")).toBeUndefined();
    }
  });

  it("enforces delivery sequence integrity and adjacent Coordination Message endpoints", () => {
    const team = persistedAgent("team");
    const child = { ...persistedAgent("team.child"), parent_id: "team" };
    const unrelated = persistedAgent("unrelated");
    const terminal = (turnId: string, sequence: number): PersistedDelivery => ({
      source_agent_id: "team",
      source_turn_id: turnId,
      destination_agent_id: "root",
      path: "wait",
      settled: false,
      sequence,
      result: completedResult("team", turnId),
    });

    let sequenceCodes: string[] = [];
    replayRegistryEntries(
      [
        customEntry({
          version: 2,
          root_session_id: "root",
          timestamp: "2026-01-01T00:00:00.000Z",
          event: "checkpoint",
          snapshot: {
            agents: [team],
            tombstones: [],
            deliveries: [terminal("team:one", 2), terminal("team:two", 2)],
            coordination_deliveries: [],
            wait_claimed_turns: [],
            next_delivery_sequence: Number.MAX_SAFE_INTEGER + 1,
          },
        }),
      ],
      "root",
      (diagnostics) => {
        sequenceCodes = diagnostics.map(({ code }) => code);
      },
    );
    expect(sequenceCodes).toEqual(["invalid-delivery-sequence"]);

    let adjacencyCodes: string[] = [];
    replayRegistryEntries(
      [
        customEntry(createRegistryEvent("root", "agent-created", { agent: team })),
        customEntry(createRegistryEvent("root", "agent-created", { agent: child })),
        customEntry(createRegistryEvent("root", "agent-created", { agent: unrelated })),
        customEntry({
          version: 2,
          root_session_id: "root",
          timestamp: "2026-01-01T00:00:01.000Z",
          event: "coordination-delivery-pending",
          delivery: {
            delivery_id: "message:bad",
            sequence: 1,
            destination_agent_id: "unrelated",
            path: "message" as const,
            settled: false,
            message: {
              customType: "minimal-subagents.message" as const,
              content: "not adjacent",
              details: {
                source_agent_id: "team.child",
                destination_agent_id: "unrelated",
                source_turn_id: "team.child:turn",
                message_id: "bad",
                delivery_id: "message:bad",
              },
            },
          },
        }),
      ],
      "root",
      (diagnostics) => {
        adjacencyCodes = diagnostics.map(({ code }) => code);
      },
    );
    expect(adjacencyCodes).toEqual(["invalid-delivery-adjacency"]);
  });

  it("requires complete live subtrees for deletion and replays re-created Agent IDs without stale turns", () => {
    const original = persistedAgent("team");
    const originalChild = { ...persistedAgent("team.child"), parent_id: "team" };
    const recreated = { ...persistedAgent("team"), session_id: "session-team-2", task: "Again" };
    const diagnostics: RegistryReplayDiagnostic[] = [];
    const replayed = replayRegistryEntries(
      [
        createRegistryEvent("root", "agent-created", { agent: original }),
        createRegistryEvent("root", "agent-created", { agent: originalChild }),
        createRegistryEvent("root", "turn-started", {
          agent_id: "team",
          turn_id: "team:turn-old",
          started_at: "2026-01-01T00:00:01.000Z",
        }),
        createRegistryEvent("root", "agent-deleted", { agent_ids: ["team"] }),
        createRegistryEvent("root", "agent-deleted", { agent_ids: ["team.child", "team"] }),
        createRegistryEvent("root", "agent-created", { agent: recreated }),
        createRegistryEvent("root", "turn-started", {
          agent_id: "team",
          turn_id: "team:turn-new",
          started_at: "2026-01-01T00:00:02.000Z",
        }),
        createRegistryEvent("root", "turn-settled", {
          result: completedResult("team", "team:turn-old"),
        }),
      ].map(customEntry),
      "root",
      (items) => diagnostics.push(...items),
    );

    expect(diagnostics.map(({ code }) => code)).toEqual([
      "invalid-agent-hierarchy",
      "invalid-event-reference",
    ]);
    expect(replayed.agents).toMatchObject([
      { agent_id: "team", session_id: "session-team-2", active_turn_id: "team:turn-new" },
    ]);
    expect(replayed.tombstones).toEqual(["team.child"]);
  });

  it("never throws while parsing arbitrary JSON values", () => {
    fc.assert(
      fc.property(fc.jsonValue(), (value) => {
        const serializedValue: JsonValue = JSON.parse(JSON.stringify(value));
        expect(() => parseRegistryEvent(serializedValue, "root")).not.toThrow();
      }),
      { numRuns: 200 },
    );
  });
});
