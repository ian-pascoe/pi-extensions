import {
  createAssistantMessageEventStream,
  fauxAssistantMessage,
  fauxToolCall,
  type AssistantMessage,
} from "@earendil-works/pi-ai";
import type { AgentSession } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { Value } from "typebox/value";
import { afterEach, expect, test, vi } from "vite-plus/test";
import {
  asModelResponse,
  disposeLiveRootSessions,
  pendingRootDeliveries,
  rootResultEntries,
  startLiveRootSession,
} from "./fixtures/live-root-session.js";

afterEach(disposeLiveRootSessions);

/** The Recording child's output for a spawned turn. */
const SPAWN_OUTPUT = "completed child turn";
/** Covers the 1 s wait-claim grace period before automatic fallback, plus scheduling slack. */
const GRACE_TIMEOUT = { timeout: 5_000 };

/** One scripted root response; it may wait on the live session before answering. */
type RootStep = (session: AgentSession) => AssistantMessage | Promise<AssistantMessage>;

type ToolArguments = Parameters<typeof fauxToolCall>[1];

const toolCall =
  (name: string, args: ToolArguments, id: string): RootStep =>
  () =>
    fauxAssistantMessage(fauxToolCall(name, args, { id }), { stopReason: "toolUse" });
/** A tool call whose arguments are read from the live session when the model answers. */
const lateToolCall =
  (name: string, args: (session: AgentSession) => ToolArguments, id: string): RootStep =>
  (session) =>
    toolCall(name, args(session), id)(session);
const reply =
  (text: string): RootStep =>
  () =>
    fauxAssistantMessage(text);
/** Keep the root turn running until automatic fallback has steered a result into Pi's queue. */
const afterResultQueued =
  (step: RootStep): RootStep =>
  async (session) => {
    await vi.waitFor(() => expect(session.agent.hasQueuedMessages()).toBe(true), GRACE_TIMEOUT);
    return step(session);
  };

/** The model-visible text and the details of one root tool result. */
function toolResult(session: AgentSession, toolCallId: string) {
  for (const entry of session.sessionManager.getBranch()) {
    if (
      entry.type === "message" &&
      entry.message.role === "toolResult" &&
      entry.message.toolCallId === toolCallId
    ) {
      return { text: JSON.stringify(entry.message.content), details: entry.message.details };
    }
  }
  throw new Error(`Expected a tool result for ${toolCallId}`);
}

const TurnIdDetailsSchema = Type.Object({ turn_id: Type.String() });

/** The turn ID one `subagent` or `agent_message` tool result reported. */
function reportedTurnId(session: AgentSession, toolCallId: string): string {
  return Value.Parse(TurnIdDetailsSchema, toolResult(session, toolCallId).details).turn_id;
}

/** The turn ID `subagent` reported for the spawn call `spawn`. */
function spawnedTurnId(session: AgentSession): string {
  return reportedTurnId(session, "spawn");
}

/** One live root Pi session whose model answers each request with the next scripted step. */
async function startScriptedRoot(steps: RootStep[]) {
  /** The serialized context of every answered model request, in order. */
  const requests: string[] = [];
  const session = await startLiveRootSession("handed", (current) => (model, context, options) => {
    const stream = createAssistantMessageEventStream();
    if (options?.signal?.aborted) {
      queueMicrotask(() =>
        stream.push({
          type: "error",
          reason: "aborted",
          error: asModelResponse(model, fauxAssistantMessage("", { stopReason: "aborted" })),
        }),
      );
      return stream;
    }
    const step = steps[requests.length] ?? reply("Done.");
    requests.push(JSON.stringify(context.messages));
    void Promise.resolve(step(current)).then((message) =>
      stream.push({
        type: "done",
        reason: message.stopReason === "toolUse" ? "toolUse" : "stop",
        message: asModelResponse(model, message),
      }),
    );
    return stream;
  });

  return {
    session,
    requests,
    resultEntries: () => rootResultEntries(session),
    pendingDeliveries: () => pendingRootDeliveries(session),
    toolResult: (toolCallId: string) => toolResult(session, toolCallId),
  };
}

/** Assert one wait reported its result as already delivered, without repeating the output. */
function expectAlreadyDelivered(
  wait: ReturnType<typeof toolResult>,
  turnId: string,
  output: string,
  /** The result is handed but not yet recorded in the caller's branch. */
  pending = false,
): void {
  expect(wait.text).not.toContain(output);
  expect(wait.text).toContain(turnId);
  const expected = {
    event: "turn",
    agent_id: "worker",
    turn_id: turnId,
    status: "completed",
    already_delivered: true,
    source_agent_id: "worker",
    source_turn_id: turnId,
  };
  expect(wait.details).toEqual(pending ? { ...expected, delivery_pending: true } : expected);
}

test("a default wait suppresses a handed result while an explicit turn_id rereads it", async () => {
  const { session, toolResult } = await startScriptedRoot([
    toolCall("subagent", { task: "Report back", agent_id: "worker" }, "spawn"),
    afterResultQueued(toolCall("subagent_wait", { agent_id: "worker" }, "wait")),
    lateToolCall(
      "subagent_wait",
      (current) => ({ agent_id: "worker", turn_id: spawnedTurnId(current) }),
      "reread",
    ),
  ]);

  await session.prompt("Spawn a worker");
  await session.waitForIdle();

  expectAlreadyDelivered(toolResult("wait"), spawnedTurnId(session), SPAWN_OUTPUT, true);
  const reread = toolResult("reread");
  expect(reread.text).toContain(SPAWN_OUTPUT);
  expect(reread.details).toMatchObject({
    event: "turn",
    turn_id: spawnedTurnId(session),
    status: "completed",
    output: SPAWN_OUTPUT,
  });
  expect(reread.details).not.toHaveProperty("already_delivered");
});

test("an already-delivered wait is not Delivery Evidence, so a result Esc discards is recovered", async () => {
  const { session, requests, resultEntries, pendingDeliveries, toolResult } =
    await startScriptedRoot([
      toolCall("subagent", { task: "Report back", agent_id: "worker" }, "spawn"),
      afterResultQueued(toolCall("subagent_wait", { agent_id: "worker" }, "wait")),
      // The root's next run: it receives the recovered result, so a default wait does not repeat it.
      toolCall("subagent_wait", { agent_id: "worker" }, "rewait"),
    ]);
  // Pi's Esc lands right after the wait returns, before Pi takes the queued result steer.
  const unsubscribe = session.subscribe((event) => {
    if (event.type === "tool_execution_end" && event.toolCallId === "wait") {
      session.clearQueue();
      void session.abort();
    }
  });

  await session.prompt("Spawn a worker");
  await session.waitForIdle();
  unsubscribe();
  expectAlreadyDelivered(toolResult("wait"), spawnedTurnId(session), SPAWN_OUTPUT, true);
  expect(requests).toHaveLength(2);
  expect(resultEntries()).toHaveLength(0);
  // The wait's own tool result did not settle the discarded result.
  expect(pendingDeliveries()).toEqual([
    expect.objectContaining({ source_agent_id: "worker", source_turn_id: spawnedTurnId(session) }),
  ]);

  await session.prompt("next");
  await session.waitForIdle();

  expect(requests[2]).toContain(SPAWN_OUTPUT);
  expect(resultEntries()).toHaveLength(1);
  expectAlreadyDelivered(toolResult("rewait"), spawnedTurnId(session), SPAWN_OUTPUT);
  await vi.waitFor(() => expect(pendingDeliveries()).toEqual([]), GRACE_TIMEOUT);
});
