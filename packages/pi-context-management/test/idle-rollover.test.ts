import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import type { CacheWarmingStatus } from "@earendil-works/pi-coding-agent";
import contextManagement from "../src/context-management-extension.js";
import { WARMING_SETTLE_MS } from "../src/idle-rollover.js";
import { createSdkHarness, reply, toolCall } from "./sdk-harness.js";

const SHORT_TTL = 300_000;
const SHORT_DELAY = 270_000;

describe("Idle Rollover in a Pi session", () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"], shouldAdvanceTime: true });
    // Pi's default short (five-minute) cache tier, whatever the developer's environment selects.
    vi.stubEnv("PI_CACHE_RETENTION", undefined);
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllEnvs();
  });

  const checkpoints = (f: Awaited<ReturnType<typeof createSdkHarness>>) =>
    f.manager.getBranch().filter((entry) => entry.type === "compaction");

  async function idleSession(options: { contextSettings?: unknown; tokens?: number } = {}) {
    const f = await createSdkHarness([contextManagement], {
      contextWindow: 1_000_000,
      contextSettings: options.contextSettings,
    });
    f.responses.push(reply("Ready.", options.tokens ?? 250_000));
    await f.session.prompt("OLD-IDLE-TASK " + "history ".repeat(2000));
    return f;
  }

  it("prepares a pausing Rollover from the warm cached prefix just before expiry", async () => {
    const f = await idleSession();
    f.responses.push(toolCall("context_rollover", { handoff: "Idle continuation." }));
    await vi.advanceTimersByTimeAsync(SHORT_DELAY);
    expect(f.requests).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(WARMING_SETTLE_MS);
    await expect.poll(() => checkpoints(f).length).toBe(1);
    await f.session.waitForIdle();

    expect(f.requests).toHaveLength(2);
    const [first, idle] = f.transcripts;
    // Cache proof: the idle request extends the exact earlier transcript and keeps its prefix.
    expect(idle?.slice(0, first?.length)).toEqual(first);
    expect(idle?.[first?.length ?? 0]).toMatchObject({ role: "assistant" });
    expect(f.requests[1]?.systemPrompt).toBe(f.requests[0]?.systemPrompt);
    expect(f.requests[1]?.toolDefinitions).toEqual(f.requests[0]?.toolDefinitions);
    expect(checkpoints(f)[0]?.summary).toContain("Idle continuation.");

    // Paused: nothing further runs, and the small new Context Window does not re-arm.
    await vi.advanceTimersByTimeAsync(SHORT_TTL * 3);
    expect(f.requests).toHaveLength(2);
    expect(f.providerRequests).toEqual([]);
    expect(f.extensionErrors).toEqual([]);
  });

  it("skips a cache that already expired, for example after the machine slept", async () => {
    const f = await idleSession();
    vi.setSystemTime(Date.now() + SHORT_TTL);
    await vi.advanceTimersByTimeAsync(SHORT_DELAY + WARMING_SETTLE_MS);
    expect(f.requests).toHaveLength(1);
    expect(checkpoints(f)).toHaveLength(0);
  });

  it("waits while Pi's idle cache warming keeps the cache alive", async () => {
    const f = await idleSession();
    let status: CacheWarmingStatus = { state: "scheduled", nextWarmAt: Date.now() + SHORT_DELAY };
    Object.defineProperty(f.session, "cacheWarmingStatus", {
      get: () => status,
      configurable: true,
    });
    const usage = reply("", 0).usage;
    /** Pi's refresh point: a warm request is in flight, then recorded and rescheduled. */
    const warm = async (last: boolean) => {
      await vi.advanceTimersByTimeAsync(SHORT_DELAY);
      status = { state: "refreshing" };
      await vi.advanceTimersByTimeAsync(WARMING_SETTLE_MS + 500);
      expect(f.requests).toHaveLength(1);
      f.manager.appendUsage("cache_warm", "anthropic", "claude-sonnet-4-5", usage);
      status = last
        ? { state: "inactive", reason: "30-minute idle safety limit reached" }
        : { state: "scheduled", nextWarmAt: Date.now() + SHORT_DELAY };
    };
    await warm(false);
    await warm(false);
    // At its idle limit Pi warms one last time and stops; the cache stays warm for one more lifetime.
    await warm(true);
    f.responses.push(toolCall("context_rollover", { handoff: "After warming." }));
    await vi.advanceTimersByTimeAsync(SHORT_DELAY - WARMING_SETTLE_MS);
    expect(f.requests).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(WARMING_SETTLE_MS * 2);
    await expect.poll(() => checkpoints(f).length).toBe(1);
    expect(f.requests).toHaveLength(2);
  });

  it("queues input that arrives mid-preparation until after the checkpoint", async () => {
    const f = await idleSession();
    f.responses.push(
      toolCall("context_notes", { action: "write", name: "idle", content: "Saved." }, "notes"),
      toolCall("context_rollover", { handoff: "Idle continuation." }, "rollover"),
      reply("Answering the returned user."),
    );
    let steered = false;
    f.session.subscribe((event) => {
      if (event.type !== "tool_execution_start" || event.toolName !== "context_notes" || steered)
        return;
      steered = true;
      void f.session.steer("USER-RETURNED");
    });
    await vi.advanceTimersByTimeAsync(SHORT_DELAY + WARMING_SETTLE_MS);
    await expect.poll(() => f.requests.length).toBe(4);
    await f.session.waitForIdle();

    expect(steered).toBe(true);
    // Neither preparation request sees the returned user's message.
    expect(JSON.stringify(f.requests[1])).not.toContain("USER-RETURNED");
    expect(JSON.stringify(f.requests[2])).not.toContain("USER-RETURNED");
    // It runs after the checkpoint, in the new Context Window.
    expect(JSON.stringify(f.requests[3])).toContain("USER-RETURNED");
    expect(JSON.stringify(f.requests[3])).toContain("Idle continuation.");
    expect(JSON.stringify(f.requests[3])).not.toContain("OLD-IDLE-TASK");
    expect(checkpoints(f)).toHaveLength(1);
    expect(f.extensionErrors).toEqual([]);
  });
});
