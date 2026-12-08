import { onTestFinished, expect, it } from "vite-plus/test";
import {
  activeFixture,
  expectPrefix,
  longSessionStream,
  seedPayload,
  type PrivateRequest,
} from "./fixtures/observer-harness.js";
import { AdvisorObserver } from "../src/advisor-observer.js";
import { readAdvisorSettings } from "../src/advisor-settings.js";
import type { AdvisorConfig } from "../src/advisor-settings.js";

async function observe(config: Partial<AdvisorConfig>) {
  const session = await activeFixture();
  const observer = new AdvisorObserver(
    session,
    {
      ...readAdvisorSettings(session).settings,
      enabled: true,
      catchUpThreshold: 1,
      // These tests size evidence by token budgets, so they leave tool results uncapped.
      maxToolResultChars: 1_000_000,
      ...config,
    },
    "headless-root",
  );
  globalThis.advisorObserverTest.settled = () => observer.settled();
  onTestFinished(() => observer.dispose());
  return { session, observer };
}

const bulky = (id: string) => `result ${id} ${"x".repeat(8_000)}`;

/** What the provider reports for a seed's JSON: its chars/4 estimate times the model's ratio. */
const reported = (request: PrivateRequest | undefined, ratio: number) =>
  seedPayload(request).tokens * ratio;

it("fits a later Context Seed to seedBudgetTokens in reported tokens when the model reports 3× Pi's estimate", async () => {
  const ratio = 3;
  const budget = 12_000;
  const privateRequests: PrivateRequest[] = [];
  globalThis.advisorObserverTest = longSessionStream(
    { "Original request": 40, "Second request": 40 },
    privateRequests,
    { result: bulky, isError: () => false, tokenRatio: ratio },
  );
  const { session, observer } = await observe({
    reviewEvery: "request",
    seedBudgetTokens: budget,
  });
  await session.prompt("Original request: refactor the parser.");
  // Forty large tool results gathered in one request exceed the budget, so the next Review
  // rebuilds the Advisor Session from a new Context Seed, now calibrated to the model.
  await session.prompt("Second request: add tests.");
  expect(observer.status.lastError).toBeNull();
  expect(privateRequests).toHaveLength(2);
  const [first, second] = privateRequests.map(seedPayload);
  expect(first?.header).toContain("Current context seed.");
  expect(second?.header).toContain("Current context seed.");
  expect(second?.header).toContain(`seedBudgetTokens (${budget} tokens)`);

  // Before any sample, the conservative fallback sizes the seed; a denser model overshoots it.
  expect(reported(privateRequests[0], ratio)).toBeGreaterThan(budget * 1.2);
  // The later seed fits the budget in reported tokens, within tolerance, without wasting it.
  expect(reported(privateRequests[1], ratio)).toBeLessThanOrEqual(budget * 1.05);
  expect(reported(privateRequests[1], ratio)).toBeGreaterThan(budget * 0.6);
  const factor = Math.ceil(ratio / 0.25) * 0.25;
  expect(second?.tokens).toBeLessThanOrEqual(budget / factor);
  expect(second?.tokens).toBeGreaterThan((budget / factor) * 0.9);
});

it("keeps its factor, and so the Advisor context prefix, steady while the ratio is stable", async () => {
  const privateRequests: PrivateRequest[] = [];
  globalThis.advisorObserverTest = longSessionStream(
    { "Original request": 40, "Second request": 40 },
    privateRequests,
    { result: bulky, isError: () => false, tokenRatio: 1.8 },
  );
  const { session } = await observe({ reviewEvery: "request", seedBudgetTokens: 12_000 });
  await session.prompt("Original request: refactor the parser.");
  await session.prompt("Second request: add tests.");
  await session.prompt("Third request.");
  // Same ratio, same factor: the re-seed keeps the first seed's size, and the later update extends it.
  const sizes = privateRequests.slice(0, 2).map((request) => seedPayload(request).tokens);
  expect(Math.abs((sizes[1] ?? 0) - (sizes[0] ?? 0))).toBeLessThan(50);
  expect(seedPayload(privateRequests[2]).header).toContain("Incremental update.");
  expectPrefix(privateRequests[2], privateRequests[1]);
});
