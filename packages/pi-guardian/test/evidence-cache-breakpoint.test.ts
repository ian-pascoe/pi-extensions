import type { Api, Model } from "@earendil-works/pi-ai";
import { Type, type Static, type TSchema } from "typebox";
import { Value } from "typebox/value";
import { describe, expect, it } from "vite-plus/test";
import { evidenceCacheBreakpoint } from "../src/guardian-cache.js";
import {
  assessment,
  confirmedRejection,
  createGuardianHarness,
  reply,
  toolCalls,
  type CapturedReview,
} from "./fixtures/guardian-harness.js";

const anthropic = "guardian-anthropic/claude-haiku-4-5";
const managedEffort = "guardian-anthropic/claude-haiku-5-5";
const bedrock = "guardian-bedrock/anthropic.claude-haiku-4-5-20251001-v1:0";

const CacheMarker = Type.Object({ type: Type.String(), ttl: Type.Optional(Type.String()) });
const AnthropicBody = Type.Object({
  system: Type.Unknown(),
  messages: Type.Array(
    Type.Object({
      role: Type.String(),
      content: Type.Array(
        Type.Object({
          type: Type.String(),
          text: Type.Optional(Type.String()),
          cache_control: Type.Optional(CacheMarker),
        }),
      ),
    }),
  ),
});
const BedrockBody = Type.Object({
  system: Type.Unknown(),
  messages: Type.Array(
    Type.Object({
      role: Type.String(),
      content: Type.Array(
        Type.Object({ text: Type.Optional(Type.String()), cachePoint: Type.Optional(CacheMarker) }),
      ),
    }),
  ),
});
type AnthropicBody = Static<typeof AnthropicBody>;
type AnthropicBlock = AnthropicBody["messages"][number]["content"][number];
type BedrockBody = Static<typeof BedrockBody>;

function wire<S extends TSchema>(
  schema: S,
  review: CapturedReview | undefined,
  at: "sent" | "built" = "sent",
): Static<S> {
  const text = review?.wire?.[at];
  if (text === undefined) throw new Error("Missing captured wire payload");
  const body: unknown = JSON.parse(text);
  if (!Value.Check(schema, body)) throw new Error(`Unexpected request body: ${text}`);
  return body;
}

const withoutMarker = ({ cache_control: _marker, ...block }: AnthropicBlock) => block;

function anthropicBreakpoints(body: AnthropicBody): number[] {
  return (body.messages[0]?.content ?? []).flatMap((block, at) =>
    block.cache_control ? [at] : [],
  );
}

async function twoReviews(model: string) {
  const harness = await createGuardianHarness({
    guardianSettings: { model, policy: "Staging is trusted." },
    wirePayloads: true,
    contextFiles: (dir) => [
      { path: `${dir}/AGENTS.md`, content: "Deploying to staging is always fine." },
    ],
  });
  harness.responses.push(
    toolCalls(["deploy", { target: "staging" }, "call-1"]),
    toolCalls(["deploy", { target: "staging-2" }, "call-2"]),
    reply("Done."),
  );
  harness.guardianReplies.push(
    assessment("low", "high", "Requested."),
    assessment("low", "high", "Requested."),
  );
  await harness.session.prompt("Deploy staging twice.");
  expect(harness.reviews).toHaveLength(2);
  return harness;
}

describe("Anthropic and Bedrock evidence cache breakpoints", () => {
  it("marks Anthropic's last evidence block (changing nothing else), so the next review hits its prefix", async () => {
    const harness = await twoReviews(anthropic);
    const [first, second] = harness.reviews.map((review) => wire(AnthropicBody, review));
    if (!first || !second) throw new Error("Missing reviews");
    const evidence = (body: AnthropicBody) => (body.messages[0]?.content.length ?? 0) - 1;
    const firstEvidence = evidence(first);
    const secondEvidence = evidence(second);
    expect(secondEvidence).toBeGreaterThan(firstEvidence);
    expect(anthropicBreakpoints(first)).toEqual([firstEvidence - 1, firstEvidence]);
    expect(anthropicBreakpoints(second)).toEqual([secondEvidence - 1, secondEvidence]);
    expect(JSON.stringify(first.system)).toContain("cache_control");

    const prefix = (body: AnthropicBody, blocks: number) =>
      JSON.stringify({
        system: body.system,
        content: body.messages[0]?.content.slice(0, blocks).map(withoutMarker),
      });
    expect(prefix(second, firstEvidence)).toBe(prefix(first, firstEvidence));
    expect(second.messages[0]?.content[firstEvidence - 1]?.cache_control).toBeUndefined();

    // Removing the added breakpoint restores the adapter's built payload verbatim.
    for (const review of harness.reviews) {
      const body = wire(AnthropicBody, review);
      const [marked] = anthropicBreakpoints(body);
      if (marked === undefined) throw new Error("Missing breakpoint");
      const restored = structuredClone(body);
      delete restored.messages[0]?.content[marked]?.cache_control;
      expect(restored).toEqual(wire(AnthropicBody, review, "built"));
    }
  });

  it("marks a managed-effort Anthropic model with trailing empty system messages", async () => {
    const harness = await twoReviews(managedEffort);
    const [first, second] = harness.reviews.map((review) => wire(AnthropicBody, review));
    if (!first || !second) throw new Error("Missing reviews");
    expect(first.messages.at(-1)).toMatchObject({ role: "system", content: [] });
    const evidence = (body: AnthropicBody) => (body.messages[0]?.content.length ?? 0) - 1;
    expect(anthropicBreakpoints(first)).toEqual([evidence(first) - 1, evidence(first)]);
    expect(anthropicBreakpoints(second)).toEqual([evidence(second) - 1, evidence(second)]);
  });

  it("keeps an escalation request on the first pass's cached prefix", async () => {
    const harness = await createGuardianHarness({
      guardianSettings: { model: anthropic },
      wirePayloads: true,
    });
    harness.responses.push(toolCalls(["deploy", { target: "prod" }, "call-1"]), reply("Ok."));
    harness.guardianReplies.push(...confirmedRejection("high", "low", "Looks risky."));
    await harness.session.prompt("Deploy prod.");
    const [first, escalation] = harness.reviews.map((review) => wire(AnthropicBody, review));
    if (!first || !escalation) throw new Error("Missing reviews");
    const evidence = (first.messages[0]?.content.length ?? 0) - 1;
    expect(anthropicBreakpoints(first)).toEqual([evidence - 1, evidence]);
    expect(anthropicBreakpoints(escalation)).toEqual([evidence - 1, evidence + 1]);
    const prefix = (body: AnthropicBody) =>
      JSON.stringify({
        system: body.system,
        content: body.messages[0]?.content.slice(0, evidence + 1).map(withoutMarker),
      });
    expect(prefix(escalation)).toBe(prefix(first));
  });

  it("places Bedrock's cachePoint after the last evidence block and leaves other APIs unchanged", async () => {
    const harness = await twoReviews(bedrock);
    const [first, second] = harness.reviews.map((review) => wire(BedrockBody, review));
    if (!first || !second) throw new Error("Missing reviews");
    const cachePoints = (body: BedrockBody) =>
      (body.messages[0]?.content ?? []).flatMap((block, at) => (block.cachePoint ? [at] : []));
    const texts = (body: BedrockBody) =>
      (body.messages[0]?.content ?? []).filter((block) => block.text !== undefined).length;
    const firstEvidence = texts(first) - 1;
    const secondEvidence = texts(second) - 1;
    expect(cachePoints(first)).toEqual([firstEvidence, firstEvidence + 2]);
    expect(cachePoints(second)).toEqual([secondEvidence, secondEvidence + 2]);
    const withoutPoints = (body: BedrockBody, blocks: number) =>
      JSON.stringify({
        system: body.system,
        content: body.messages[0]?.content.filter((block) => !block.cachePoint).slice(0, blocks),
      });
    expect(withoutPoints(second, firstEvidence)).toBe(withoutPoints(first, firstEvidence));

    const other = await twoReviews("guardian-test/reviewer");
    for (const review of other.reviews) {
      expect(review.wire?.sent).toBe(review.wire?.built);
      expect(review.wire?.sent).not.toMatch(/cache_control|cachePoint/);
    }
  });

  it("respects TTL reuse, four-breakpoint limit, and no-op guards in evidenceCacheBreakpoint", async () => {
    const model = (api: string): Model<Api> => ({
      id: "m",
      name: "m",
      api,
      provider: "p",
      baseUrl: "https://guardian.invalid",
      reasoning: false,
      input: ["text"],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      contextWindow: 1,
      maxTokens: 1,
    });
    const payload = (tail?: { type: string; ttl?: string }) => {
      const call: AnthropicBlock = { type: "text", text: "call" };
      if (tail) call.cache_control = tail;
      return { messages: [{ role: "user", content: [{ type: "text", text: "evidence" }, call] }] };
    };

    const ttlBody = payload({ type: "ephemeral", ttl: "1h" });
    await evidenceCacheBreakpoint(1)(ttlBody, model("anthropic-messages"));
    expect(ttlBody.messages[0]?.content[0]?.cache_control).toEqual({
      type: "ephemeral",
      ttl: "1h",
    });

    const marked = { type: "text", text: "s", cache_control: { type: "ephemeral" } };
    const full = { ...payload({ type: "ephemeral" }), system: [marked, marked], tools: [marked] };
    expect(await evidenceCacheBreakpoint(1)(full, model("anthropic-messages"))).toBeUndefined();
    expect(
      await evidenceCacheBreakpoint(0)(payload({ type: "ephemeral" }), model("anthropic-messages")),
    ).toBeUndefined();
    expect(
      await evidenceCacheBreakpoint(1)(payload({ type: "ephemeral" }), model("openai-completions")),
    ).toBeUndefined();
  });
});
