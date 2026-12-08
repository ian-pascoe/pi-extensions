import { onTestFinished, expect, it, vi } from "vite-plus/test";
import type { AgentSession } from "@earendil-works/pi-coding-agent";
import {
  activeFixture,
  effectful,
  longSessionStream,
  seedPayload,
  type LongSessionOptions,
  type PrivateRequest,
} from "./fixtures/observer-harness.js";
import type { AdvisorFinding } from "../src/advisor-contract.js";
import { AdvisorObserver } from "../src/advisor-observer.js";
import { readAdvisorSettings, type AdvisorConfig } from "../src/advisor-settings.js";

async function observe(config: Partial<AdvisorConfig>) {
  const session = await activeFixture();
  const settings: AdvisorConfig = {
    ...readAdvisorSettings(session).settings,
    enabled: true,
    catchUpThreshold: 1,
    ...config,
  };
  const observer = new AdvisorObserver(session, settings, "headless-root");
  globalThis.advisorObserverTest.settled = () => observer.settled();
  globalThis.advisorObserverTest.beforeTask = () => observer.beforeTask();
  onTestFinished(() => observer.dispose());
  return { session, observer };
}

/** Interventions recorded in the observed session, as their model-visible text. */
function delivered(session: AgentSession): string[] {
  return session.messages.flatMap((message) =>
    message.role !== "custom" || message.customType !== "pi-advisor"
      ? []
      : Array.isArray(message.content)
        ? []
        : [message.content],
  );
}

/** Tool-Call References of the observed tool calls a private request supplied. */
function refsIn(request: PrivateRequest | undefined): string[] {
  return seedPayload(request).evidence.messages.flatMap(
    (message: { role: string; content: { type: string; ref?: string }[] }) =>
      message.role === "assistant"
        ? message.content.flatMap((block) =>
            block.type === "toolCall" && block.ref ? [block.ref] : [],
          )
        : [],
  );
}

/** `until(n)` resolves once the observed agent has completed `n` turns, after handlers settle. */
function turnGate() {
  let turns = 0;
  const waiting: { turn: number; resolve: () => void }[] = [];
  return {
    until(turn: number): Promise<void> {
      if (turns >= turn) return Promise.resolve();
      const { promise, resolve } = Promise.withResolvers<void>();
      waiting.push({ turn, resolve });
      return promise;
    },
    watch(session: AgentSession) {
      session.subscribe((event) => {
        if (event.type !== "turn_end") return;
        turns++;
        for (const waiter of waiting.filter((entry) => entry.turn <= turns))
          setTimeout(waiter.resolve, 0);
      });
    },
  };
}

/** Each Review in one private Advisor Session has the same system prompt and tools. */
function expectStableAdvisorPrefix(requests: PrivateRequest[]) {
  expect(requests.length).toBeGreaterThan(1);
  for (const request of requests.slice(1)) {
    expect(request.systemPrompt).toEqual(requests[0]?.systemPrompt);
    expect(request.tools).toEqual(requests[0]?.tools);
  }
}

/** Successful tool calls with effects, so every turn starts a Review under the default cadence. */
const ok: LongSessionOptions = {
  result: (id) => `ok ${id}`,
  isError: () => false,
  call: effectful,
};

it("withholds a Superseded Finding and has the next Review re-validate it", async () => {
  const privateRequests: PrivateRequest[] = [];
  const gate = turnGate();
  let parser: AdvisorFinding | undefined;
  let style: AdvisorFinding | undefined;
  let deferred: unknown;
  globalThis.advisorObserverTest = longSessionStream({ "Fix the parser": 1 }, privateRequests, {
    ...ok,
    hold: (review) => (review === 1 ? gate.until(2) : undefined),
    report: (review, request) => {
      if (review === 1) {
        const [ref] = refsIn(request);
        parser = {
          severity: "concern",
          message: "The parser fix was not verified.",
          evidence: { refs: [ref ?? ""] },
        };
        style = {
          severity: "nit",
          message: "Name the parser helper consistently.",
          evidence: { quote: "ok 0-0" },
        };
        return { findings: [parser, style] };
      }
      deferred = seedPayload(request).evidence.deferredFindings;
      return { findings: parser ? [parser] : [] };
    },
  });
  const { session, observer } = await observe({ catchUpThreshold: "off" });
  gate.watch(session);
  await session.prompt("Fix the parser");
  expect(observer.status).toMatchObject({ lastError: null, backlog: 0, deferredFindings: 0 });
  expect(privateRequests).toHaveLength(2);
  expect(deferred).toEqual({ instruction: expect.any(String), findings: [parser, style] });
  expect(delivered(session)).toEqual(["Advisor concern: The parser fix was not verified."]);
  const final = session.messages.findLastIndex((message) => message.role === "assistant");
  const intervention = session.messages.findIndex((message) => message.role === "custom");
  expect(intervention).toBeGreaterThan(final);
  expectStableAdvisorPrefix(privateRequests);
});

it("defers a Superseded Finding only once, so turns arriving faster than Reviews never starve a Concern", async () => {
  const privateRequests: PrivateRequest[] = [];
  const gate = turnGate();
  const concern: AdvisorFinding = {
    severity: "concern",
    message: "The parser fix was not verified.",
    evidence: { quote: "ok 0-0" },
  };
  const nit: AdvisorFinding = {
    severity: "nit",
    message: "Name the parser helper consistently.",
    evidence: { quote: "ok 0-0" },
  };
  let revalidating: unknown;
  let reworded: AdvisorFinding | undefined;
  globalThis.advisorObserverTest = longSessionStream({ "Fix the parser": 4 }, privateRequests, {
    ...ok,
    hold: (review) => (review <= 2 ? gate.until(review + 1) : undefined),
    report: (review, request) => {
      if (review === 1) return { findings: [concern, nit] };
      if (review !== 2) return { findings: [] };
      revalidating = seedPayload(request).evidence.deferredFindings?.findings;
      reworded = {
        severity: "concern",
        message: "The later edit still leaves the parser unverified.",
        evidence: { refs: refsIn(request).slice(-1) },
      };
      return { findings: [reworded, nit] };
    },
  });
  const { session, observer } = await observe({ catchUpThreshold: "off" });
  gate.watch(session);
  let observedTurns = 0;
  globalThis.advisorObserverTest.turnEnd = async () => {
    if (++observedTurns === 4)
      await vi.waitFor(() => expect(privateRequests.length).toBeGreaterThanOrEqual(3));
  };
  await session.prompt("Fix the parser");
  await vi.waitFor(() => expect(observer.status).toMatchObject({ state: "armed", backlog: 0 }));
  expect(observer.status).toMatchObject({
    lastError: null,
    deferredFindings: 0,
    droppedFindings: { superseded: 1 },
  });
  expect(revalidating).toEqual([concern, nit]);
  expect(delivered(session)).toEqual([
    "Advisor concern: The later edit still leaves the parser unverified.",
  ]);
  const intervention = session.messages.findIndex((message) => message.role === "custom");
  const final = session.messages.findLastIndex((message) => message.role === "assistant");
  expect(intervention).toBeGreaterThan(0);
  expect(intervention).toBeLessThan(final);
});

it("delivers at most maxNitsPerRequest Nits per request, never capping Concerns", async () => {
  const privateRequests: PrivateRequest[] = [];
  const finding = (severity: AdvisorFinding["severity"], message: string): AdvisorFinding => ({
    severity,
    message,
    evidence: { quote: "ok" },
  });
  const first = [
    ...["A", "B", "C", "D"].map((name) => finding("concern", `Concern ${name}.`)),
    ...["A", "B", "C"].map((name) => finding("nit", `Nit ${name}.`)),
  ];
  globalThis.advisorObserverTest = longSessionStream({ "First request": 1 }, privateRequests, {
    ...ok,
    report: (review) => ({
      findings: review === 1 ? first : review === 2 ? [finding("nit", "Nit D.")] : [],
    }),
  });
  const { session, observer } = await observe({ maxFindingsPerReview: 8, maxNitsPerRequest: 2 });
  await session.prompt("First request");
  expect(observer.status).toMatchObject({
    lastError: null,
    droppedFindings: { overNitCap: 2, unsupported: 0 },
  });
  expect(delivered(session).toSorted((left, right) => left.localeCompare(right))).toEqual([
    "Advisor concern: Concern A.",
    "Advisor concern: Concern B.",
    "Advisor concern: Concern C.",
    "Advisor concern: Concern D.",
    "Advisor nit: Nit A.",
    "Advisor nit: Nit B.",
  ]);
});

it("drops findings that cite no evidence or a Tool-Call Reference the Advisor was not given", async () => {
  const privateRequests: PrivateRequest[] = [];
  globalThis.advisorObserverTest = longSessionStream({ "Fix the parser": 1 }, privateRequests, {
    ...ok,
    report: (review, request) => {
      if (review !== 1) return { findings: [] };
      const [ref] = refsIn(request);
      return {
        findings: [
          {
            severity: "concern",
            message: "Cited finding.",
            evidence: { refs: [`\`${ref ?? ""}\``] },
          },
          { severity: "nit", message: "Quoted finding.", evidence: { quote: "ok 0-0" } },
          { severity: "concern", message: "Invented reference.", evidence: { refs: ["ZZZZZZZZ"] } },
          { severity: "blocker", message: "Uncited finding.", evidence: {} },
        ],
      };
    },
  });
  const { session, observer } = await observe({});
  await session.prompt("Fix the parser");
  expect(observer.status).toMatchObject({
    lastError: null,
    droppedFindings: { overNitCap: 0, unsupported: 2 },
  });
  expect(delivered(session)).toEqual([
    "Advisor concern: Cited finding.",
    "Advisor nit: Quoted finding.",
  ]);
  const cited = session.messages.find((message) => message.role === "custom");
  expect(cited?.role === "custom" && cited.details).toMatchObject({
    evidence: { refs: [refsIn(privateRequests[0])[0]] },
  });
  expectStableAdvisorPrefix(privateRequests);
});

it("ends a Review without findings after two invalid advisor_report calls instead of looping", async () => {
  const privateRequests: PrivateRequest[] = [];
  globalThis.advisorObserverTest = longSessionStream({}, privateRequests, {
    ...ok,
    report: () => ({ findings: [{ severity: "concern", message: "Unsupported." }] }),
  });
  const { session, observer } = await observe({});
  await session.prompt("Answer");
  expect(observer.status).toMatchObject({
    state: "armed",
    lastError: null,
    backlog: 0,
    droppedFindings: { invalidReviews: 1 },
  });
  expect(privateRequests).toHaveLength(2);
  expect(delivered(session)).toEqual([]);
});

it("accepts null for an optional field of an advisor_report finding's evidence like omitting it", async () => {
  const privateRequests: PrivateRequest[] = [];
  globalThis.advisorObserverTest = longSessionStream({}, privateRequests, {
    ...ok,
    report: () => ({
      findings: [
        {
          severity: "concern",
          message: "Cited.",
          evidence: JSON.parse('{ "quote": "Answer", "refs": null }'),
        },
      ],
    }),
  });
  const { session, observer } = await observe({});
  await session.prompt("Answer");
  expect(observer.status).toMatchObject({
    lastError: null,
    droppedFindings: { invalidReviews: 0, unsupported: 0 },
  });
  expect(delivered(session)).toEqual(["Advisor concern: Cited."]);
});
