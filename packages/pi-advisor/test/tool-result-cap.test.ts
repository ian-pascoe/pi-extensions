import { readFileSync } from "node:fs";
import { onTestFinished, expect, it } from "vite-plus/test";
import {
  activeFixture,
  expectPrefix,
  longSessionStream,
  seedPayload,
  type PrivateRequest,
} from "./fixtures/observer-harness.js";
import { AdvisorObserver } from "../src/advisor-observer.js";
import { readAdvisorSettings, type AdvisorConfig } from "../src/advisor-settings.js";

/** A result whose head, middle, and tail are distinguishable. */
const big = (id: string, size = 30_000) =>
  `HEAD ${id} ${"a".repeat(size / 2)} MIDDLE ${"b".repeat(size / 2)} TAIL ${id}`;

async function observe(config: Partial<AdvisorConfig>) {
  const session = await activeFixture();
  const observer = new AdvisorObserver(
    session,
    { ...readAdvisorSettings(session).settings, enabled: true, catchUpThreshold: 1, ...config },
    "headless-root",
  );
  globalThis.advisorObserverTest.settled = () => observer.settled();
  onTestFinished(() => observer.dispose());
  return { session, observer };
}

type Block = { type: string; text?: string; ref?: string };
type ResultMessage = {
  role: string;
  ref?: string;
  isError?: boolean;
  content: Block[];
};
const results = (messages: ResultMessage[]) => messages.filter((m) => m.role === "toolResult");
const refs = (messages: ResultMessage[]) =>
  messages
    .filter((m) => m.role === "assistant")
    .flatMap((m) => m.content.flatMap((block) => (block.ref ? [block.ref] : [])));

it("caps an oversized tool result in a seed and an incremental update, keeping its Tool-Call Reference", async () => {
  const privateRequests: PrivateRequest[] = [];
  globalThis.advisorObserverTest = longSessionStream(
    { "First request": 1, "Second request": 1 },
    privateRequests,
    { result: (id) => big(id), isError: () => false },
  );
  const { session, observer } = await observe({ reviewEvery: "request" });
  const longPrompt = `First request: ${"u".repeat(12_000)}`;
  await session.prompt(longPrompt);
  await session.prompt("Second request: add tests.");
  expect(observer.status.lastError).toBeNull();
  const file = session.sessionManager.getSessionFile();
  expect(file).toBeTruthy();
  const stored = readFileSync(file ?? "", "utf8");

  const seed = seedPayload(privateRequests[0]);
  const update = seedPayload(privateRequests[1]);
  expect(seed.header).toContain("Current context seed.");
  expect(update.header).toContain("Incremental update.");
  for (const { evidence } of [seed, update]) {
    const messages: ResultMessage[] = evidence.messages;
    const [result] = results(messages);
    expect(result).toBeDefined();
    const text = result?.content[0]?.text ?? "";
    expect(text).toMatch(/^HEAD \d+-\d+ a+/);
    expect(text).toMatch(/b+ TAIL \d+-\d+$/);
    expect(text).not.toContain("MIDDLE");
    expect(text).toContain(file ?? "");
    expect(text.length).toBeLessThan(4_000 + 400);
    expect(result?.isError).toBe(false);
    expect(refs(messages)).toContain(result?.ref);
    expect(stored).toContain("MIDDLE");
  }
  // User text is never capped.
  expect(JSON.stringify(seed.evidence.messages)).toContain(longPrompt);
  expectPrefix(privateRequests[1], privateRequests[0]);
});
