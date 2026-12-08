import { describe, expect, it, onTestFinished, vi } from "vite-plus/test";
import { textTokens } from "../src/guardian-evidence.js";
import {
  assessment,
  createGuardianHarness,
  reply,
  toolCalls,
  type CapturedReview,
} from "./fixtures/guardian-harness.js";

function evidenceBlocks(review: CapturedReview | undefined): string[] {
  const [message] = review?.messages ?? [];
  if (message?.role !== "user" || !Array.isArray(message.content)) return [];
  return message.content.slice(0, -1).map((part) => (part.type === "text" ? part.text : ""));
}

const blockTokens = (blocks: readonly string[]) =>
  blocks.reduce((sum, block) => sum + textTokens(block), 0);

async function overflowingSession(turns: number, promptTokens: (estimated: number) => number) {
  const harness = await createGuardianHarness({
    guardianSettings: { model: "guardian-test/reviewer", evidenceBudgetTokens: 3_000 },
    promptTokens,
  });
  for (let turn = 0; turn < turns; turn++)
    harness.responses.push(
      toolCalls(["deploy", { target: `${turn}:${"x".repeat(300)}` }, `call-${turn}`]),
    );
  harness.responses.push(reply("Done."));
  harness.guardianReplies.push(
    ...Array.from({ length: turns }, () => assessment("low", "high", "Requested.")),
  );
  await harness.session.prompt("Deploy every target, one at a time.");
  return harness;
}

describe("Guardian prompt-cache stability", () => {
  it("keeps successive reviews on an identical, append-only request prefix", async () => {
    const harness = await createGuardianHarness({
      guardianSettings: { model: "guardian-test/reviewer", policy: "Staging is trusted." },
      contextFiles: (dir) => [
        { path: `${dir}/AGENTS.md`, content: "Deploying to staging is always fine." },
      ],
    });
    harness.responses.push(
      toolCalls(["deploy", { target: "staging" }, "call-1"]),
      toolCalls(["lookup", { query: "status" }, "call-2"]),
      toolCalls(["deploy", { target: "staging-2" }, "call-3"]),
      reply("Done."),
    );
    harness.guardianReplies.push(
      assessment("low", "high", "Requested."),
      assessment("low", "high", "Requested."),
    );
    await harness.session.prompt("Deploy staging twice, checking status in between.");
    const [first, second] = harness.reviews;
    if (!first || !second) throw new Error("Missing reviews");

    expect(second.systemPrompt).toBe(first.systemPrompt);
    const content = (review: typeof first) => {
      const [message] = review.messages;
      if (message?.role !== "user" || !Array.isArray(message.content))
        throw new Error("Expected one user message with content blocks");
      return { timestamp: message.timestamp, blocks: message.content };
    };
    const earlier = content(first);
    const later = content(second);
    expect(later.timestamp).toBe(earlier.timestamp);
    const prefix = earlier.blocks.slice(0, -1);
    expect(later.blocks.slice(0, prefix.length)).toEqual(prefix);
    expect(later.blocks.length).toBeGreaterThan(earlier.blocks.length);
  });

  it("re-anchors rarely when evidence overflows its budget and keeps calibration across reload", async () => {
    const turns = 32;
    const harness = await overflowingSession(turns, (estimated) => Math.ceil(estimated * 1.5));
    const rawBudget = Math.floor(3_000 / 1.5);
    const evidence = harness.reviews.map(evidenceBlocks);
    const perTurn = blockTokens(evidence.at(-1)?.slice(-1) ?? []);
    const reanchors: number[] = [];
    let growth = 0;
    const growthAtReanchor: number[] = [];
    for (const [index, blocks] of evidence.entries()) {
      expect(blockTokens(blocks)).toBeLessThanOrEqual(rawBudget);
      expect(blocks[0]).toBe(evidence[0]?.[0]);
      if (index === 0) continue;
      const previous = evidence[index - 1] ?? [];
      if (previous.every((block, at) => blocks[at] === block))
        growth += blockTokens(blocks.slice(previous.length));
      else {
        reanchors.push(index);
        growthAtReanchor.push(growth + perTurn);
        growth = 0;
      }
    }
    expect(reanchors.length).toBeGreaterThanOrEqual(2);
    expect(reanchors.length).toBeLessThanOrEqual(turns / 4);
    for (const between of growthAtReanchor.slice(1))
      expect(between).toBeGreaterThanOrEqual(rawBudget / 2 - perTurn);

    // Reloaded session preserves provider token calibration from recorded entries.
    const scale = (estimated: number) => Math.ceil(estimated * 2.5);
    const first = await overflowingSession(16, scale);
    const reloaded = await createGuardianHarness({
      guardianSettings: { model: "guardian-test/reviewer", evidenceBudgetTokens: 3_000 },
      manager: first.manager,
      promptTokens: scale,
    });
    reloaded.responses.push(
      toolCalls(["deploy", { target: `again:${"x".repeat(300)}` }, "call-again"]),
      reply("Done."),
    );
    reloaded.guardianReplies.push(assessment("low", "high", "Requested."));
    await reloaded.session.prompt("Deploy once more.");
    const tokens = blockTokens(evidenceBlocks(reloaded.reviews[0]));
    expect(tokens).toBeLessThanOrEqual(1_200);
    expect(tokens).toBeGreaterThan(400);
  });

  it("keeps the Guarded Agent's requests byte-identical with Guardian enabled, disabled, or absent", async () => {
    async function conversation(options: Parameters<typeof createGuardianHarness>[0]) {
      vi.useFakeTimers({ toFake: ["Date", "performance"], now: 1_700_000_000_000 });
      onTestFinished(() => {
        vi.useRealTimers();
      });
      const harness = await createGuardianHarness(options);
      harness.responses.push(
        toolCalls(
          ["deploy", { target: "staging" }, "call-1"],
          ["lookup", { query: "q" }, "call-2"],
        ),
        toolCalls(["script", { targets: ["a"] }, "call-3"]),
        reply("Done."),
      );
      harness.guardianReplies.push(
        ...Array.from({ length: 3 }, () => assessment("low", "high", "Ok.")),
      );
      await harness.session.prompt("Deploy staging, then run the script.");
      vi.useRealTimers();
      return harness.agentContexts.map((request) => request.replaceAll(harness.dir, "<workspace>"));
    }

    const without = await conversation({ withoutGuardian: true });
    const disabled = await conversation({ guardianSettings: { enabled: false } });
    const enabled = await conversation({ guardianSettings: { model: "guardian-test/reviewer" } });
    expect(without).toHaveLength(3);
    expect(without[0]).toContain("Deploy the given target.");
    expect(disabled).toEqual(without);
    expect(enabled).toEqual(without);
  });
});
