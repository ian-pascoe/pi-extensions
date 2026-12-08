import { onTestFinished, expect, it, vi } from "vite-plus/test";
import { fileURLToPath } from "node:url";
import type { Context } from "@earendil-works/pi-ai";
import { estimateTokens } from "@earendil-works/pi-coding-agent";
import {
  activeFixture,
  conversation,
  effectful,
  expectPrefix,
  longSessionStream,
  seedPayload,
  type PrivateRequest,
} from "./fixtures/observer-harness.js";
import type { AdvisorFinding } from "../src/advisor-contract.js";
import { AdvisorObserver, type AdvisorMode } from "../src/advisor-observer.js";
import { readAdvisorSettings, type AdvisorConfig } from "../src/advisor-settings.js";

/** Short, successful observed tool results unless a test marks some as errors. */
const ok = { result: (id: string) => `ok ${id}`, isError: () => false };

async function observe(
  config: Partial<AdvisorConfig>,
  settings: Parameters<typeof activeFixture>[0] = {},
  extensions: string[] = [],
  mode: AdvisorMode = "headless-root",
) {
  const session = await activeFixture(settings, extensions);
  const observer = new AdvisorObserver(
    session,
    { ...readAdvisorSettings(session).settings, enabled: true, catchUpThreshold: 1, ...config },
    mode,
  );
  if (mode === "headless-root") globalThis.advisorObserverTest.settled = () => observer.settled();
  onTestFinished(() => observer.dispose());
  return { session, observer };
}

/** Observed messages a Review received, as role/text pairs for compact comparison. */
function received(request: PrivateRequest | undefined): string[] {
  return seedPayload(request).evidence.messages.map(
    (message: { role: string; content: { type: string; text?: string; name?: string }[] }) =>
      `${message.role}:${message.content.map((block) => block.text ?? block.name).join("")}`,
  );
}

it('reviews a multi-turn request once, at its completion, under reviewEvery "request"', async () => {
  const privateRequests: PrivateRequest[] = [];
  globalThis.advisorObserverTest = longSessionStream(
    { "First request": 5, "Second request": 3 },
    privateRequests,
    ok,
  );
  const { session, observer } = await observe({ reviewEvery: "request" });
  await session.prompt("First request: refactor the parser.");
  expect(observer.status).toMatchObject({ lastError: null, backlog: 0 });
  expect(privateRequests).toHaveLength(1);
  const first = received(privateRequests[0]);
  expect(first).toHaveLength(12);
  expect(first[0]).toBe("user:First request: refactor the parser.");
  expect(first.at(-1)).toBe("assistant:Done");

  await session.prompt("Second request: add tests.");
  expect(observer.status).toMatchObject({ lastError: null, backlog: 0 });
  expect(privateRequests).toHaveLength(2);
  expect(seedPayload(privateRequests[1]).header).toContain("Incremental update.");
  expect(received(privateRequests[1])[0]).toBe("user:Second request: add tests.");
  expectPrefix(privateRequests[1], privateRequests[0]);
});

it("finishes a request's Review across observed compaction after the request, then reseeds", async () => {
  const privateRequests: PrivateRequest[] = [];
  globalThis.advisorObserverTest = longSessionStream(
    { "Big request": 3, "Next request": 1 },
    privateRequests,
    {
      isError: () => false,
      report: (review) => ({
        findings:
          review === 1
            ? [{ severity: "nit", message: "Name the parser helper.", evidence: { quote: "Done" } }]
            : [],
      }),
    },
  );
  const { session, observer } = await observe(
    { reviewEvery: "request" },
    { compaction: { enabled: false, keepRecentTokens: 1_000 } },
    [],
    "interactive",
  );
  await session.prompt("Big request");
  expect(observer.status.state).toBe("reviewing");
  await session.compact();
  await vi.waitFor(() => expect(observer.status.state).toBe("armed"));
  expect(observer.status).toMatchObject({ lastError: null, backlog: 0 });
  expect(privateRequests).toHaveLength(1);
  expect(
    session.sessionManager
      .getBranch()
      .some((entry) => entry.type === "custom_message" && entry.customType === "pi-advisor"),
  ).toBe(true);
  await session.prompt("Next request");
  await vi.waitFor(() => expect(privateRequests).toHaveLength(2));
  await vi.waitFor(() => expect(observer.status.state).toBe("armed"));
  const next = seedPayload(privateRequests[1]);
  expect(next.header).toContain("Current context seed.");
  expect(JSON.stringify(next.evidence.messages)).toContain(
    "Summary: the user asked to refactor the parser.",
  );
});

it('reviews a tool-error turn at once, then the rest of the request, under reviewEvery "request"', async () => {
  const privateRequests: PrivateRequest[] = [];
  globalThis.advisorObserverTest = longSessionStream({ "Fix the build": 5 }, privateRequests, {
    ...ok,
    isError: (id) => id === "0-1",
  });
  const { session, observer } = await observe({ reviewEvery: "request" });
  await session.prompt("Fix the build");
  expect(observer.status).toMatchObject({ lastError: null, backlog: 0 });
  expect(privateRequests).toHaveLength(2);
  const [failed, rest] = privateRequests.map(received);
  expect(failed?.at(-1)).toBe("toolResult:ok 0-1");
  expect(rest?.at(-1)).toBe("assistant:Done");
  expect([...(failed ?? []), ...(rest ?? [])]).toHaveLength(conversation(session.messages).length);
});

const annotatedTools = fileURLToPath(
  new URL("./fixtures/annotated-tools-extension.ts", import.meta.url),
);
const readTurn = { name: "read", arguments: { path: "/missing" } };

it("reviews a run of read-only turns once, with the edit that follows them", async () => {
  const privateRequests: PrivateRequest[] = [];
  globalThis.advisorObserverTest = longSessionStream({ "Explore then edit": 4 }, privateRequests, {
    ...ok,
    call: (id) => (id === "0-3" ? effectful(id) : readTurn),
  });
  const { session, observer } = await observe({});
  await session.prompt("Explore then edit");
  expect(observer.status).toMatchObject({ lastError: null, backlog: 0 });
  // One Review covers the request, all three read turns, and the command; one the answer.
  expect(privateRequests.map((request) => received(request).length)).toEqual([9, 1]);
  expect(received(privateRequests[1])).toEqual(["assistant:Done"]);
  expectPrefix(privateRequests[1], privateRequests[0]);
});

it.each([
  ["a tool annotated readOnlyHint: true", [{ name: "lookup", arguments: {} }], true],
  ["a tool annotated readOnlyHint: false", [{ name: "mutate", arguments: {} }], false],
  ["a read alongside bash", [readTurn, { name: "bash", arguments: { command: "true" } }], false],
])("classifies a turn that calls %s for its Review", async (_name, calls, readOnly) => {
  const privateRequests: PrivateRequest[] = [];
  globalThis.advisorObserverTest = longSessionStream({ "One batch": 1 }, privateRequests, {
    ...ok,
    call: () => calls,
  });
  const { session, observer } = await observe({}, {}, [annotatedTools]);
  await session.prompt("One batch");
  expect(observer.status).toMatchObject({ lastError: null, backlog: 0 });
  const sizes = privateRequests.map((request) => received(request).length);
  expect(sizes).toEqual(readOnly ? [calls.length + 3] : [calls.length + 2, 1]);
});

it("leaves reviewEvery 3 unchanged for read-only turns", async () => {
  const privateRequests: PrivateRequest[] = [];
  globalThis.advisorObserverTest = longSessionStream({ "Long read": 7 }, privateRequests, {
    ...ok,
    call: () => readTurn,
  });
  const { session, observer } = await observe({ reviewEvery: 3 });
  await session.prompt("Long read");
  expect(observer.status).toMatchObject({ lastError: null, backlog: 0 });
  expect(privateRequests.map((request) => received(request).length)).toEqual([7, 6, 3]);
});

/** Pi's estimate of an Advisor context, without the newest prompt that started the request. */
function sessionTokens(request: PrivateRequest | undefined): number {
  return (request?.messages ?? [])
    .slice(0, -1)
    .reduce((sum, message) => sum + estimateTokens(message), 0);
}

it("compacts the Advisor Session natively to stay under maxSessionTokens, keeping bookkeeping and prefix stability", async () => {
  const privateRequests: PrivateRequest[] = [];
  const summaries: Context[] = [];
  const parser: AdvisorFinding = {
    severity: "concern",
    message: "The parser change lacks a test.",
    evidence: { quote: "Done" },
  };
  const lexer: AdvisorFinding = {
    severity: "concern",
    message: "The lexer change lacks a test.",
    evidence: { quote: "Done" },
  };
  const concerns = new Map([
    [1, [parser]],
    [2, [lexer]],
    [3, [parser]],
  ]);
  const requests = Array.from({ length: 10 }, (_, index) => `Request ${index + 1}.`);
  globalThis.advisorObserverTest = longSessionStream(
    Object.fromEntries(requests.map((request) => [request, 1])),
    privateRequests,
    {
      result: (id) => `result ${id} ${"x".repeat(8_000)}`,
      isError: () => false,
      reportContextTokens: true,
      summaries,
      report: (review) => ({ findings: concerns.get(review) ?? [] }),
    },
  );
  const { session, observer } = await observe(
    { reviewEvery: "request", maxSessionTokens: 4_000 },
    { compaction: { enabled: false, keepRecentTokens: 1_000 } },
  );
  for (const request of requests) await session.prompt(request);
  expect(observer.status.lastError).toBeNull();
  expect(privateRequests).toHaveLength(10);
  expect(summaries.length).toBeGreaterThanOrEqual(2);
  expect(Math.max(...privateRequests.slice(1).map(sessionTokens))).toBeLessThanOrEqual(4_000);
  expect(JSON.stringify(privateRequests[2]?.messages)).toContain(
    "Summary: the user asked to refactor the parser.",
  );
  // Deferred Concerns and prior-finding suppression survive compaction.
  const third = seedPayload(privateRequests[2]);
  expect(third.header).toContain("Incremental update.");
  expect(third.evidence.deferredFindings.findings).toEqual([lexer]);
  const delivered = session.messages.flatMap((message) =>
    message.role === "custom" && message.customType === "pi-advisor" ? [message.content] : [],
  );
  expect(delivered).toEqual(["Advisor concern: The parser change lacks a test."]);
  for (const [index, request] of privateRequests.entries()) {
    const previous = privateRequests[index - 1];
    if (!previous) continue;
    expect(request.systemPrompt).toEqual(previous.systemPrompt);
    expect(request.tools).toEqual(previous.tools);
    if (request.summariesBefore === previous.summariesBefore) expectPrefix(request, previous);
  }
});

it("reseeds instead of pausing when Advisor Session compaction is cancelled", async () => {
  const privateRequests: PrivateRequest[] = [];
  const summaries: Context[] = [];
  const requests = ["Request 1.", "Request 2.", "Request 3."];
  globalThis.advisorObserverTest = longSessionStream(
    Object.fromEntries(requests.map((request) => [request, 1])),
    privateRequests,
    { isError: () => false, summaries },
  );
  globalThis.advisorObserverTest.privateBeforeCompact = () => ({ cancel: true });
  const { session, observer } = await observe(
    { reviewEvery: "request", maxSessionTokens: 4_000, reviewTimeoutMs: 1_000 },
    { compaction: { enabled: false, keepRecentTokens: 1_000 } },
    [],
    "interactive",
  );
  for (const request of requests) {
    await session.prompt(request);
    await vi.waitFor(() => expect(observer.status.state).toBe("armed"), { timeout: 5_000 });
  }
  expect(observer.status.lastError).toBeNull();
  expect(privateRequests).toHaveLength(3);
  expect(seedPayload(privateRequests[1]).header).toContain("Incremental update.");
  expect(seedPayload(privateRequests[2]).header).toContain("Current context seed.");
  expect(privateRequests[2]?.messages).toHaveLength(1);
});

it("leaves a Context Management Advisor Session to its own Rollover instead of compacting it", async () => {
  const privateRequests: PrivateRequest[] = [];
  const summaries: Context[] = [];
  const requests = ["Request 1.", "Request 2.", "Request 3."];
  globalThis.advisorObserverTest = longSessionStream(
    Object.fromEntries(requests.map((request) => [request, 1])),
    privateRequests,
    { isError: () => false, summaries },
  );
  const { session, observer } = await observe(
    {
      reviewEvery: "request",
      maxSessionTokens: 1_000,
      allowedTools: ["read", "context_notes", "context_history", "context_rollover"],
    },
    { compaction: { enabled: false, keepRecentTokens: 500 } },
    [fileURLToPath(new URL("../../pi-context-management/src/index.ts", import.meta.url))],
  );
  for (const request of requests) await session.prompt(request);
  expect(observer.status.lastError).toBeNull();
  expect(privateRequests).toHaveLength(3);
  expect(summaries).toEqual([]);
  expectPrefix(privateRequests[2], privateRequests[1]);
});
