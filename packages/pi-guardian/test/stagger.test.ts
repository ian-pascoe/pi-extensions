import { describe, expect, it } from "vite-plus/test";
import {
  assessment,
  classified,
  createGuardianHarness,
  DeferredClassifierReply,
  GatedReply,
  reply,
  toolCalls,
} from "./fixtures/guardian-harness.js";

const reviewer = { model: "guardian-test/reviewer" } as const;
const allowed = () => new GatedReply(assessment("low", "high", "Requested."));

function deploys(...targets: string[]) {
  return toolCalls(
    ...targets.map((target): [string, { target: string }, string] => [
      "deploy",
      { target },
      `call-${target}`,
    ]),
  );
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 50));

describe("staggered sibling reviews", () => {
  it("staggers siblings until the first streams, then runs up to four concurrently", async () => {
    const harness = await createGuardianHarness({
      guardianSettings: { ...reviewer, reviewTimeoutMs: 5_000 },
    });
    const gated = Array.from({ length: 6 }, allowed);
    harness.guardianReplies.push(...gated);
    harness.responses.push(deploys("a", "b", "c", "d", "e", "f"), reply("Ok."));
    const prompt = harness.session.prompt("Deploy six.");

    await gated[0]?.requested;
    await settle();
    expect(harness.reviews).toHaveLength(1);

    gated[0]?.begin();
    await Promise.all(gated.slice(1, 4).map((entry) => entry.requested));
    await settle();
    expect(harness.reviews).toHaveLength(4);

    for (const entry of gated) {
      await entry.requested;
      entry.complete();
    }
    await prompt;
    expect(harness.executed).toHaveLength(6);
  });

  it("does not deadlock waiting siblings when the first fails or the session aborts", async () => {
    const failHarness = await createGuardianHarness({
      guardianSettings: { ...reviewer, reviewTimeoutMs: 5_000 },
    });
    const [first, second] = [allowed(), allowed()];
    failHarness.guardianReplies.push(first, second);
    failHarness.responses.push(deploys("a", "b"), reply("Ok."));
    const failPrompt = failHarness.session.prompt("Deploy a and b.");
    await first.requested;
    await settle();
    first.fail("Provider unavailable");
    await second.requested;
    second.complete();
    await failPrompt;
    expect(failHarness.executed).toEqual(["deploy:b"]);

    const abortHarness = await createGuardianHarness({
      guardianSettings: { ...reviewer, reviewTimeoutMs: 60_000 },
    });
    const [a, b] = [allowed(), allowed()];
    abortHarness.guardianReplies.push(a, b);
    abortHarness.responses.push(deploys("a", "b"), reply("Ok."));
    const abortPrompt = abortHarness.session.prompt("Deploy a and b.");
    await a.requested;
    await settle();
    await abortHarness.session.abort();
    await abortPrompt;
    expect(abortHarness.reviews).toHaveLength(1);
    expect(abortHarness.executed).toEqual([]);
  });

  it("starts classifier batch siblings concurrently without waiting for the first pass", async () => {
    const harness = await createGuardianHarness({
      guardianSettings: {
        classifierModel: "guardian-test/judge",
        model: reviewer.model,
        reviewTimeoutMs: 5_000,
      },
    });
    let started = 0;
    let release: () => void = () => {};
    const bothStarted = new Promise<void>((resolve) => {
      release = resolve;
    });
    const answers = classified({ low: 0.95, medium: 0.05 }, { high: 0.9, medium: 0.1 });
    const pass = async () => {
      if (++started === 2) release();
      await bothStarted;
      return answers;
    };
    harness.classifierReplies.push(
      new DeferredClassifierReply(pass),
      new DeferredClassifierReply(pass),
    );
    harness.responses.push(deploys("a", "b"), reply("Ok."));
    await harness.session.prompt("Deploy a and b.");
    expect(harness.classifications).toHaveLength(2);
    expect(harness.executed.toSorted()).toEqual(["deploy:a", "deploy:b"]);
  });
});
