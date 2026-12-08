import type {
  AgentEndEvent,
  AgentStartEvent,
  MessageEndEvent,
  MessageStartEvent,
  MessageUpdateEvent,
} from "@earendil-works/pi-coding-agent";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import { taggedTheme } from "@ian-pascoe/pi-utils/ui-testing";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import {
  type TokenizedOutputCounter,
  type TokenizedOutputCounterLoader,
  registerTpsTracker,
  type TpsTrackerContext,
  type TpsTrackerLifecycleHost,
} from "../src/tps-tracker-core.js";

class RecordingLifecycleHost implements TpsTrackerLifecycleHost {
  agentStart: Parameters<TpsTrackerLifecycleHost["onAgentStart"]>[0] | undefined;
  messageStart: Parameters<TpsTrackerLifecycleHost["onMessageStart"]>[0] | undefined;
  messageUpdate: Parameters<TpsTrackerLifecycleHost["onMessageUpdate"]>[0] | undefined;
  messageEnd: Parameters<TpsTrackerLifecycleHost["onMessageEnd"]>[0] | undefined;
  agentEnd: Parameters<TpsTrackerLifecycleHost["onAgentEnd"]>[0] | undefined;

  onAgentStart(handler: Parameters<TpsTrackerLifecycleHost["onAgentStart"]>[0]) {
    this.agentStart = handler;
  }
  onMessageStart(handler: Parameters<TpsTrackerLifecycleHost["onMessageStart"]>[0]) {
    this.messageStart = handler;
  }
  onMessageUpdate(handler: Parameters<TpsTrackerLifecycleHost["onMessageUpdate"]>[0]) {
    this.messageUpdate = handler;
  }
  onMessageEnd(handler: Parameters<TpsTrackerLifecycleHost["onMessageEnd"]>[0]) {
    this.messageEnd = handler;
  }
  onAgentEnd(handler: Parameters<TpsTrackerLifecycleHost["onAgentEnd"]>[0]) {
    this.agentEnd = handler;
  }
}

class RecordingTrackerContext implements TpsTrackerContext {
  modelId: string | undefined;
  readonly theme = taggedTheme;
  readonly statuses: (string | undefined)[] = [];
  readonly notifications: string[] = [];

  constructor(modelId = "test-model") {
    this.modelId = modelId;
  }
  notify(message: string) {
    this.notifications.push(message);
  }
  setStatus(_key: string, text: string | undefined) {
    this.statuses.push(text);
  }
}

class RecordingTokenCounterLoader implements TokenizedOutputCounterLoader {
  constructor(private readonly counter: TokenizedOutputCounter | null) {}
  async loadTokenizedOutputCounter() {
    return this.counter;
  }
}

function assistantMessage(output = 0): AssistantMessage {
  return {
    role: "assistant",
    content: [],
    api: "test",
    provider: "test",
    model: "test-model",
    usage: {
      input: 0,
      output,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: output,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason: "stop",
    timestamp: 0,
  };
}

function messageStartEvent(): MessageStartEvent {
  return { type: "message_start", message: assistantMessage() };
}

function messageUpdateEvent(delta: string, output = 0): MessageUpdateEvent {
  const message = assistantMessage(output);
  return {
    type: "message_update",
    message,
    assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta, partial: message },
  };
}

function messageEndEvent(output = 0): MessageEndEvent {
  return { type: "message_end", message: assistantMessage(output) };
}

function requireHandler<T>(handler: T | undefined): T {
  if (handler === undefined) throw new Error("Expected registered TPS lifecycle handler");
  return handler;
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(100);
});

afterEach(() => {
  vi.useRealTimers();
});

describe("TPS Tracker extension", () => {
  it("prefers Official Output Count and resets totals for each agent run", async () => {
    const host = new RecordingLifecycleHost();
    const context = new RecordingTrackerContext();
    registerTpsTracker(host, new RecordingTokenCounterLoader(null));

    await requireHandler(host.agentStart)(
      { type: "agent_start" } satisfies AgentStartEvent,
      context,
    );
    await requireHandler(host.messageStart)(messageStartEvent(), context);
    await requireHandler(host.messageUpdate)(messageUpdateEvent("first", 12), context);
    vi.advanceTimersByTime(1_000);
    await requireHandler(host.messageUpdate)(messageUpdateEvent("second", 12), context);
    await requireHandler(host.messageEnd)(messageEndEvent(12), context);
    await requireHandler(host.agentEnd)(
      { type: "agent_end", messages: [] } satisfies AgentEndEvent,
      context,
    );

    expect(context.statuses.at(-1)).toBeUndefined();
    expect(context.notifications[0]).toContain("12 tok/s");
    expect(context.notifications[0]).toContain("12 tokens in 1.0s streaming");

    await requireHandler(host.agentStart)(
      { type: "agent_start" } satisfies AgentStartEvent,
      context,
    );
    await requireHandler(host.agentEnd)(
      { type: "agent_end", messages: [] } satisfies AgentEndEvent,
      context,
    );
    expect(context.notifications[1]).toContain("0 tokens in 0.0s streaming");
  });

  it("resets tokenized message text while aggregating multiple messages", async () => {
    const host = new RecordingLifecycleHost();
    const context = new RecordingTrackerContext();
    const inputs: string[] = [];
    registerTpsTracker(
      host,
      new RecordingTokenCounterLoader({
        countOutputTokens: (text) => {
          inputs.push(text);
          return text.length;
        },
      }),
    );

    await requireHandler(host.agentStart)(
      { type: "agent_start" } satisfies AgentStartEvent,
      context,
    );
    await Promise.resolve();
    await requireHandler(host.messageStart)(messageStartEvent(), context);
    await requireHandler(host.messageUpdate)(messageUpdateEvent("first"), context);
    vi.advanceTimersByTime(1_000);
    await requireHandler(host.messageUpdate)(messageUpdateEvent("!"), context);
    await requireHandler(host.messageEnd)(messageEndEvent(), context);
    await requireHandler(host.messageStart)(messageStartEvent(), context);
    await requireHandler(host.messageUpdate)(messageUpdateEvent("second"), context);
    vi.advanceTimersByTime(2_000);
    await requireHandler(host.messageUpdate)(messageUpdateEvent("!"), context);
    await requireHandler(host.messageEnd)(messageEndEvent(), context);
    await requireHandler(host.agentEnd)(
      { type: "agent_end", messages: [] } satisfies AgentEndEvent,
      context,
    );

    expect(inputs).toContain("second!");
    expect(
      inputs.filter((text) => text.includes("second")).every((text) => !text.includes("first")),
    ).toBe(true);
    expect(context.notifications[0]).toContain("4 tok/s");
    expect(context.notifications[0]).toContain("13 tokens in 3.0s streaming");
  });
});
