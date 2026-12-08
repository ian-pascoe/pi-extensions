import { describe, expect, it } from "vite-plus/test";
import type { GuardianOptions } from "../src/guardian-settings.js";
import {
  assessment,
  createGuardianHarness,
  reply,
  toolCalls,
} from "./fixtures/guardian-harness.js";

const reviewer = { model: "guardian-test/reviewer", thinkingLevel: "off" } as const;

async function deployOnce(settings: GuardianOptions, replies: (string | Error)[]) {
  const harness = await createGuardianHarness({ guardianSettings: { ...reviewer, ...settings } });
  harness.responses.push(toolCalls(["deploy", { target: "prod" }, "call-1"]), reply("Ok."));
  harness.guardianReplies.push(...replies);
  await harness.session.prompt("Deploy prod.");
  const [entry] = harness.entries("pi-guardian-review");
  return { harness, entry };
}

describe("Escalation Pass", () => {
  it("runs on a first-pass rejection with low thinking, and its allow decides", async () => {
    const { harness, entry } = await deployOnce({}, [
      assessment("high", "low", "Looks risky."),
      assessment("medium", "high", "The user asked to deploy prod."),
    ]);
    expect(harness.reviews.map((review) => review.escalation)).toEqual([false, true]);
    expect(harness.reviews[0]?.options?.reasoning).toBeUndefined();
    expect(harness.reviews[1]?.options?.reasoning).toBe("low");
    expect(harness.executed).toEqual(["deploy:prod"]);
    expect(entry).toMatchObject({
      result: "allowed",
      risk: "medium",
      authorization: "high",
      cost: 0.0022,
      escalation: {
        firstPass: { risk: "high", riskCategory: "destruction", authorization: "low" },
        result: "assessed",
        model: "guardian-test/reviewer",
      },
    });
  });

  it("rejects with the second pass's assessment when it confirms the Rejection", async () => {
    const { harness, entry } = await deployOnce({}, [
      assessment("high", "low", "Looks risky."),
      assessment("critical", "unknown", "Overwrites production data.", "destruction"),
    ]);
    expect(harness.executed).toEqual([]);
    expect(entry).toMatchObject({
      result: "rejected",
      risk: "critical",
      rationale: "Overwrites production data.",
      escalation: { result: "assessed", firstPass: { risk: "high" } },
    });
  });

  it("keeps the first pass's Rejection when the Escalation Pass fails", async () => {
    const { harness, entry } = await deployOnce({}, [
      assessment("high", "low", "Looks risky."),
      new Error("overloaded"),
    ]);
    expect(harness.executed).toEqual([]);
    expect(entry).toMatchObject({
      result: "rejected",
      risk: "high",
      rationale: "Looks risky.",
      escalation: { result: "failed", failure: expect.stringMatching(/overloaded/) },
    });
  });

  it("fails closed when a first-pass uncategorized critical retry is malformed", async () => {
    const { harness, entry } = await deployOnce({}, [
      assessment("critical", "unknown", "Wipes prod.", null),
      "not json",
    ]);
    expect(harness.reviews).toHaveLength(2);
    expect(harness.executed).toEqual([]);
    expect(entry).toMatchObject({ result: "failed", blocked: true, retried: true });
    expect(entry).not.toHaveProperty("escalation");
  });
});
