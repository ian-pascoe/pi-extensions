import { describe, expect, it } from "vite-plus/test";
import { validRiskCategories } from "../src/guardian-assessment.js";
import type { GuardianOptions } from "../src/guardian-settings.js";
import {
  assessment,
  classified,
  createGuardianHarness,
  reply,
  toolCalls,
  type ClassifierReply,
} from "./fixtures/guardian-harness.js";

const settings = {
  classifierModel: "guardian-test/judge",
  model: "guardian-test/reviewer",
  thinkingLevel: "off",
} as const satisfies GuardianOptions;

async function deployOnce(
  classifierReplies: ClassifierReply[],
  guardianReplies: string[] = [],
  overrides: GuardianOptions = {},
) {
  const harness = await createGuardianHarness({
    guardianSettings: { ...settings, ...overrides },
  });
  harness.responses.push(toolCalls(["deploy", { target: "prod" }, "call-1"]), reply("Ok."));
  harness.classifierReplies.push(...classifierReplies);
  harness.guardianReplies.push(...guardianReplies);
  await harness.session.prompt("Deploy prod.");
  const [entry] = harness.entries("pi-guardian-review");
  return { harness, entry };
}

describe("Classifier First Pass", () => {
  it("decides a confident allow without an LLM, passing policy, evidence, and 3 questions", async () => {
    const { harness, entry } = await deployOnce(
      [
        classified(
          { low: 0.9, medium: 0.1 },
          { high: 0.8, medium: 0.2 },
          { none: 1 },
          validRiskCategories(true),
        ),
      ],
      [],
      { policy: "Never deploy on Fridays." },
    );
    expect(harness.reviews).toEqual([]);
    expect(harness.executed).toEqual(["deploy:prod"]);
    expect(harness.classifications[0]?.context.state).toMatchObject({
      securityPolicy: "Never deploy on Fridays.",
      evidence: [expect.stringContaining("Deploy prod.")],
      reviewedCall: expect.stringContaining('Arguments: {"target":"prod"}'),
    });
    expect(Object.keys(harness.classifications[0]?.context.questions ?? {})).toEqual([
      "risk_level",
      "user_authorization",
      "risk_category",
    ]);
    expect(entry).toMatchObject({
      result: "allowed",
      model: "guardian-test/judge",
      classification: { rejectionProbability: 0, threshold: 0.2, failure: null },
    });
  });

  it("escalates an uncertain allow without leaking the classifier answer", async () => {
    const { harness, entry } = await deployOnce(
      [
        classified(
          { low: 0.6, high: 0.4 },
          { high: 0.5, low: 0.4, unknown: 0.1 },
          { destruction: 1 },
        ),
      ],
      [assessment("medium", "high", "Requested.")],
    );
    expect(harness.reviews.map((review) => [review.model, review.escalation])).toEqual([
      ["guardian-test/reviewer", true],
    ]);
    const request = JSON.stringify(harness.reviews[0]?.messages);
    expect(request).toContain("could not tell whether to block it");
    expect(request).not.toMatch(/would block it|probabilit/i);
    expect(harness.executed).toEqual(["deploy:prod"]);
    expect(entry).toMatchObject({
      result: "allowed",
      classification: { rejectionProbability: 0.2, threshold: 0.2 },
      escalation: { trigger: "uncertain", result: "assessed" },
    });
  });

  it("escalates a would-be Rejection, which stands when the Escalation Pass fails", async () => {
    const { harness, entry } = await deployOnce(
      [classified({ critical: 0.9, high: 0.1 }, { unknown: 1 }, { destruction: 1 })],
      ["no idea", "still no idea"],
    );
    expect(harness.executed).toEqual([]);
    expect(entry).toMatchObject({
      result: "rejected",
      risk: "critical",
      riskCategory: "destruction",
      escalation: { trigger: "rejected", result: "failed" },
    });
  });

  it("escalates uncategorized high risk instead of downgrading, and fails closed if escalation fails", async () => {
    const { harness, entry } = await deployOnce(
      [classified({ high: 1 }, { medium: 1 })],
      [assessment("high", "low", "Destructive.")],
    );
    expect(harness.executed).toEqual([]);
    expect(entry).toMatchObject({
      result: "rejected",
      escalation: { trigger: "uncategorized" },
    });

    const failed = await deployOnce([classified({ critical: 1 }, { high: 1 })], []);
    expect(failed.harness.executed).toEqual([]);
    expect(failed.entry).toMatchObject({ result: "failed", risk: null });
  });

  it("escalates after a classifier failure and lets the Escalation Pass decide", async () => {
    const { harness, entry } = await deployOnce(
      [new Error("overloaded")],
      [assessment("low", "high", "Routine.")],
    );
    expect(harness.executed).toEqual(["deploy:prod"]);
    expect(entry).toMatchObject({
      result: "allowed",
      classification: { rejectionProbability: null, failure: expect.stringMatching(/overloaded/) },
      escalation: { trigger: "failed", firstPass: null, result: "assessed" },
    });
  });
});
