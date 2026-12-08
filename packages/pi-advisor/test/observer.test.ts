import { onTestFinished, expect, it, vi } from "vite-plus/test";
import {
  createAssistantMessageEventStream,
  fauxAssistantMessage,
  type Api,
  type AssistantMessage,
  type Context,
  type Model,
  type ToolCall,
} from "@earendil-works/pi-ai";
import {
  activeFixture,
  conversation,
  expectPrefix,
  longSessionStream,
  seedPayload,
  type PrivateRequest,
} from "./fixtures/observer-harness.js";
import { AdvisorObserver } from "../src/advisor-observer.js";
import { readAdvisorSettings } from "../src/advisor-settings.js";

function makeMessage(
  model: Model<Api>,
  text = "Done",
  call?: { id: string; name: string; arguments: ToolCall["arguments"] },
): AssistantMessage {
  const message: AssistantMessage = {
    ...fauxAssistantMessage(text),
    model: model.id,
    provider: model.provider,
    api: model.api,
  };
  if (call) {
    message.content = [
      { type: "toolCall", id: call.id, name: call.name, arguments: call.arguments },
    ];
    message.stopReason = "toolUse";
  }
  return message;
}

function sendDone(message: AssistantMessage, gate?: Promise<void>) {
  const stream = createAssistantMessageEventStream();
  const reason = message.stopReason === "toolUse" ? "toolUse" : "stop";
  const publish = () => stream.push({ type: "done", reason, message });
  if (gate) void gate.then(publish);
  else queueMicrotask(publish);
  return stream;
}

const isPrivate = (context: Context) =>
  context.tools?.some((tool) => tool.name === "advisor_report") ?? false;

const reportCall = (id: string, args: ToolCall["arguments"]) => ({
  id,
  name: "advisor_report",
  arguments: args,
});

it.each(["none", "blocker"] as const)(
  "reviews %s without changing the observed request prefix or restarting headless completion",
  async (severity) => {
    const main: Context[] = [];
    const reviews: Context[] = [];
    globalThis.advisorObserverTest = {
      stream(model, context) {
        const privateRole = isPrivate(context);
        (privateRole ? reviews : main).push(
          structuredClone({
            ...context,
            tools: (context.tools ?? []).map(({ name, description, parameters }) => ({
              name,
              description,
              parameters,
            })),
          }),
        );
        return sendDone(
          makeMessage(
            model,
            "Done",
            privateRole
              ? reportCall(
                  "report-1",
                  severity === "none"
                    ? { severity }
                    : {
                        findings: [
                          {
                            severity,
                            message: "Completion lacks a verification run.",
                            evidence: { quote: "Done" },
                          },
                        ],
                      },
                )
              : undefined,
          ),
        );
      },
    };
    const session = await activeFixture();
    const observer = new AdvisorObserver(
      session,
      { ...readAdvisorSettings(session).settings, enabled: true, catchUpThreshold: "off" },
      "headless-root",
    );
    globalThis.advisorObserverTest.settled = () => observer.settled();
    onTestFinished(() => observer.dispose());
    await session.prompt("Review this task, without changing it.");
    expect(observer.status).toMatchObject({
      state: "armed",
      lastError: null,
      backlog: 0,
      effectiveModel: "observer-fixture/model",
      effectiveThinkingLevel: "high",
    });
    expect(reviews).toHaveLength(1);
    expect(main).toHaveLength(1);
    expect(main[0]?.tools).not.toContainEqual(expect.objectContaining({ name: "advisor_report" }));
    expect(conversation(session.messages)).toHaveLength(severity === "none" ? 2 : 3);
    if (severity === "blocker")
      expect(session.messages.at(-1)).toMatchObject({
        role: "custom",
        customType: "pi-advisor",
        display: true,
      });
  },
);

it("queues a streaming nit without steering the active agent", async () => {
  let mainCalls = 0;
  let reviews = 0;
  const mainContexts: string[] = [];
  globalThis.advisorObserverTest = {
    stream(model, context) {
      if (isPrivate(context)) {
        reviews++;
        return sendDone(
          makeMessage(
            model,
            "Done",
            reportCall(`report-${reviews}`, {
              findings:
                reviews === 1
                  ? [
                      {
                        severity: "nit",
                        message: "Use the shorter expression.",
                        evidence: { quote: "Done" },
                      },
                    ]
                  : [],
            }),
          ),
        );
      }
      mainCalls++;
      mainContexts.push(JSON.stringify(context.messages));
      return sendDone(
        makeMessage(
          model,
          "Done",
          mainCalls === 1
            ? { id: "main-read", name: "read", arguments: { path: "/no-advisor-test-file" } }
            : undefined,
        ),
      );
    },
  };
  const session = await activeFixture();
  const observer = new AdvisorObserver(
    session,
    { ...readAdvisorSettings(session).settings, enabled: true, catchUpThreshold: 1 },
    "interactive",
  );
  globalThis.advisorObserverTest.settled = () => observer.settled();
  onTestFinished(() => observer.dispose());
  await session.prompt("Use one tool");
  expect(mainCalls).toBe(2);
  expect(mainContexts[1]).not.toContain("Use the shorter expression.");
  expect(session.messages.at(-1)).toMatchObject({
    role: "custom",
    customType: "pi-advisor",
    details: { severity: "nit", message: "Use the shorter expression." },
  });
});

it("records every finding before starting one Corrective Turn", async () => {
  const reviewStarted = Promise.withResolvers<void>();
  const releaseReview = Promise.withResolvers<void>();
  let mainCalls = 0;
  let reviews = 0;
  let correctiveContext = "";
  globalThis.advisorObserverTest = {
    stream(model, context) {
      if (isPrivate(context)) {
        reviews++;
        const msg = makeMessage(
          model,
          "Done",
          reportCall(
            `report-${reviews}`,
            reviews === 1
              ? {
                  findings: [
                    {
                      severity: "nit",
                      message: "Simplify the helper.",
                      evidence: { quote: "Done" },
                    },
                    {
                      severity: "blocker",
                      message: "Verify the first invariant.",
                      evidence: { quote: "Done" },
                    },
                    {
                      severity: "blocker",
                      message: "Verify the second invariant.",
                      evidence: { quote: "Done" },
                    },
                  ],
                }
              : { findings: [] },
          ),
        );
        if (reviews === 1) {
          reviewStarted.resolve();
          return sendDone(msg, releaseReview.promise);
        }
        return sendDone(msg);
      }
      if (++mainCalls === 2) correctiveContext = JSON.stringify(context.messages);
      return sendDone(makeMessage(model));
    },
  };
  const session = await activeFixture();
  const observer = new AdvisorObserver(
    session,
    {
      ...readAdvisorSettings(session).settings,
      enabled: true,
      catchUpThreshold: "off",
      maxCorrectiveTurns: 1,
    },
    "interactive",
  );
  globalThis.advisorObserverTest.settled = () => observer.settled();
  onTestFinished(() => observer.dispose());
  const prompt = session.prompt("Complete once");
  await reviewStarted.promise;
  await prompt;
  releaseReview.resolve();
  await vi.waitFor(() => expect(mainCalls).toBe(2));
  await vi.waitFor(() => expect(observer.status.backlog).toBe(0));
  expect(correctiveContext.indexOf("Simplify the helper.")).toBeLessThan(
    correctiveContext.indexOf("Verify the first invariant."),
  );
  expect(correctiveContext.indexOf("Verify the first invariant.")).toBeLessThan(
    correctiveContext.indexOf("Verify the second invariant."),
  );
});

it("deduplicates a Review at its highest severity and permits later escalation", async () => {
  let reviews = 0;
  globalThis.advisorObserverTest = {
    stream(model, context) {
      if (!isPrivate(context)) return sendDone(makeMessage(model));
      reviews++;
      return sendDone(
        makeMessage(
          model,
          "Done",
          reportCall(`report-${reviews}`, {
            findings:
              reviews === 1
                ? [
                    { severity: "nit", message: "Check `foo_bar`.", evidence: { quote: "Done" } },
                    {
                      severity: "concern",
                      message: "**Check foo_bar.**",
                      evidence: { quote: "Done" },
                    },
                    {
                      severity: "nit",
                      message: "Lower priority first Review.",
                      evidence: { quote: "Done" },
                    },
                  ]
                : [
                    { severity: "nit", message: "Check foo_bar.", evidence: { quote: "Done" } },
                    { severity: "blocker", message: "Check foo_bar.", evidence: { quote: "Done" } },
                    {
                      severity: "concern",
                      message: "Lower priority second Review.",
                      evidence: { quote: "Done" },
                    },
                  ],
          }),
        ),
      );
    },
  };
  const session = await activeFixture();
  const observer = new AdvisorObserver(
    session,
    {
      ...readAdvisorSettings(session).settings,
      enabled: true,
      catchUpThreshold: "off",
      maxFindingsPerReview: 1,
    },
    "headless-root",
  );
  globalThis.advisorObserverTest.settled = () => observer.settled();
  onTestFinished(() => observer.dispose());
  await session.prompt("First");
  await session.prompt("Second");
  expect(
    session.messages
      .filter((message) => message.role === "custom" && message.customType === "pi-advisor")
      .map((message) => message.role === "custom" && JSON.stringify(message.details)),
  ).toEqual([
    JSON.stringify({
      severity: "concern",
      message: "**Check foo_bar.**",
      evidence: { quote: "Done" },
    }),
    JSON.stringify({ severity: "blocker", message: "Check foo_bar.", evidence: { quote: "Done" } }),
  ]);
});

it("defers every distinct Concern during one cooldown and re-evaluates the set", async () => {
  let reviews = 0;
  const reviewPrompts: string[] = [];
  globalThis.advisorObserverTest = {
    stream(model, context) {
      if (!isPrivate(context)) return sendDone(makeMessage(model));
      reviews++;
      reviewPrompts.push(JSON.stringify(context.messages.at(-1)));
      const findings =
        reviews === 1
          ? [
              { severity: "concern", message: "First concern.", evidence: { quote: "Done" } },
              { severity: "concern", message: "Second concern.", evidence: { quote: "Done" } },
            ]
          : [
              { severity: "concern", message: "Third concern.", evidence: { quote: "Done" } },
              { severity: "concern", message: "Fourth concern.", evidence: { quote: "Done" } },
            ];
      return sendDone(makeMessage(model, "Done", reportCall(`report-${reviews}`, { findings })));
    },
  };
  const session = await activeFixture();
  const observer = new AdvisorObserver(
    session,
    { ...readAdvisorSettings(session).settings, enabled: true, catchUpThreshold: "off" },
    "headless-root",
  );
  globalThis.advisorObserverTest.settled = () => observer.settled();
  onTestFinished(() => observer.dispose());
  for (let turn = 0; turn < 4; turn++) await session.prompt(`Step ${turn}`);
  expect(reviewPrompts[2]).toContain("Third concern.");
  expect(reviewPrompts[2]).toContain("Fourth concern.");
  expect(
    session.messages.filter(
      (message) => message.role === "custom" && message.customType === "pi-advisor",
    ),
  ).toHaveLength(4);
});

it("pauses when a Review omits its terminating report", async () => {
  globalThis.advisorObserverTest = {
    stream: (model) => sendDone(makeMessage(model)),
  };
  const session = await activeFixture();
  const observer = new AdvisorObserver(
    session,
    { ...readAdvisorSettings(session).settings, enabled: true, catchUpThreshold: 1 },
    "headless-root",
  );
  globalThis.advisorObserverTest.settled = () => observer.settled();
  onTestFinished(() => observer.dispose());
  await session.prompt("Complete normally");
  expect(observer.status).toMatchObject({
    state: "paused",
    lastError: "Advisor Review did not call advisor_report",
  });
});

it("pauses on the independent review deadline without cancelling the observed agent", async () => {
  globalThis.advisorObserverTest = {
    stream(model, context, options) {
      if (!isPrivate(context)) return sendDone(makeMessage(model));
      const stream = createAssistantMessageEventStream();
      const message = makeMessage(model);
      options?.signal?.addEventListener(
        "abort",
        () =>
          stream.push({
            type: "error",
            reason: "aborted",
            error: { ...message, stopReason: "aborted" },
          }),
        { once: true },
      );
      return stream;
    },
  };
  const session = await activeFixture();
  const observer = new AdvisorObserver(
    session,
    {
      ...readAdvisorSettings(session).settings,
      enabled: true,
      catchUpThreshold: 1,
      reviewTimeoutMs: 20,
    },
    "headless-root",
  );
  globalThis.advisorObserverTest.settled = () => observer.settled();
  onTestFinished(() => observer.dispose());
  await session.prompt("Finish normally");
  expect(observer.status.state).toBe("paused");
  expect(observer.status.lastError).toMatch(/deadline/i);
  expect(session.messages.at(-1)).toMatchObject({ role: "assistant", stopReason: "stop" });
});

it("enforces investigative calls independently of the catch-up setting", async () => {
  let calls = 0;
  globalThis.advisorObserverTest = {
    stream(model, context) {
      if (!isPrivate(context)) return sendDone(makeMessage(model));
      calls++;
      return sendDone(
        makeMessage(model, "Done", {
          id: `read-${calls}`,
          name: "read",
          arguments: { path: "/no-advisor-test-file" },
        }),
      );
    },
  };
  const session = await activeFixture();
  const observer = new AdvisorObserver(
    session,
    {
      ...readAdvisorSettings(session).settings,
      enabled: true,
      catchUpThreshold: "off",
      maxToolCalls: 1,
    },
    "headless-root",
  );
  globalThis.advisorObserverTest.settled = () => observer.settled();
  onTestFinished(() => observer.dispose());
  await session.prompt("Finish normally");
  expect(observer.status.lastError).toMatch(/tool-call limit/);
  expect(calls).toBe(2);
  expect(conversation(session.messages)).toHaveLength(2);
});

it("keeps configurable child correction and final reviews inside the owner await", async () => {
  let mainCalls = 0;
  let reviewCalls = 0;
  const parentFindings: string[] = [];
  const reviewPrompts: string[] = [];
  globalThis.advisorObserverTest = {
    stream(model, context) {
      if (!isPrivate(context)) {
        mainCalls++;
        return sendDone(makeMessage(model));
      }
      reviewCalls++;
      reviewPrompts.push(JSON.stringify(context.messages.at(-1)));
      return sendDone(
        makeMessage(
          model,
          "Done",
          reportCall(`report-${reviewCalls}`, {
            findings: [
              {
                severity: "blocker",
                message: `Verify failure ${reviewCalls}.`,
                evidence: { quote: "Done" },
              },
            ],
          }),
        ),
      );
    },
  };
  const session = await activeFixture();
  const observer = new AdvisorObserver(
    session,
    {
      ...readAdvisorSettings(session).settings,
      enabled: true,
      catchUpThreshold: "off",
      maxCorrectiveTurns: 2,
    },
    "owned-child",
    {
      onIntervention: (finding) => {
        parentFindings.push(finding.message);
      },
    },
  );
  onTestFinished(() => observer.dispose());
  observer.beforeTask();
  await session.prompt("Perform original child task");
  expect(mainCalls).toBe(1);
  await observer.finishOwnedTurn();
  expect(mainCalls).toBe(3);
  expect(reviewCalls).toBe(3);
  expect(parentFindings).toEqual(["Verify failure 1.", "Verify failure 2.", "Verify failure 3."]);
  expect(observer.status.backlog).toBe(0);
  expect(reviewPrompts[1]).toContain("Incremental update");
  expect(reviewPrompts[1]).not.toContain("Perform original child task");
});

it("disabling an in-flight review discards its late finding", async () => {
  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  globalThis.advisorObserverTest = {
    stream(model, context) {
      if (!isPrivate(context)) return sendDone(makeMessage(model));
      started.resolve();
      return sendDone(
        makeMessage(
          model,
          "Done",
          reportCall("late", {
            findings: [
              { severity: "blocker", message: "Stale advice", evidence: { quote: "Done" } },
            ],
          }),
        ),
        release.promise,
      );
    },
  };
  const session = await activeFixture();
  const config = {
    ...readAdvisorSettings(session).settings,
    enabled: true,
    catchUpThreshold: "off" as const,
  };
  const observer = new AdvisorObserver(session, config, "owned-child");
  onTestFinished(() => observer.dispose());
  await session.prompt("Continue");
  await started.promise;
  observer.configure({ ...config, enabled: false });
  release.resolve();
  await observer.finishOwnedTurn();
  await observer.dispose();
  expect(conversation(session.messages)).toHaveLength(2);
  expect(observer.status.state).toBe("disabled");
});

it("coalesces backlog and releases threshold seven below seven, not only at zero", async () => {
  let mainCalls = 0;
  let reviews = 0;
  const first = Promise.withResolvers<void>();
  const second = Promise.withResolvers<void>();
  const eighth = Promise.withResolvers<void>();
  const secondStarted = Promise.withResolvers<void>();
  globalThis.advisorObserverTest = {
    stream(model, context) {
      if (isPrivate(context)) {
        reviews++;
        const msg = makeMessage(
          model,
          "Done",
          reportCall(`report-${reviews}`, { severity: "none" }),
        );
        if (reviews === 1) return sendDone(msg, first.promise);
        if (reviews === 2) {
          secondStarted.resolve();
          return sendDone(msg, second.promise);
        }
        return sendDone(msg);
      }
      mainCalls++;
      if (mainCalls < 8)
        return sendDone(
          makeMessage(model, "Done", {
            id: `main-${mainCalls}`,
            name: "read",
            arguments: { path: "/no-advisor-test-file" },
          }),
        );
      eighth.resolve();
      return sendDone(makeMessage(model));
    },
  };
  const session = await activeFixture();
  const observer = new AdvisorObserver(
    session,
    { ...readAdvisorSettings(session).settings, enabled: true, catchUpThreshold: 7 },
    "owned-child",
  );
  onTestFinished(() => observer.dispose());
  const prompt = session.prompt("Run eight observed turns");
  await vi.waitFor(() => expect(observer.status.backlog).toBe(7));
  expect(mainCalls).toBe(7);
  expect(reviews).toBe(1);
  first.resolve();
  await eighth.promise;
  await secondStarted.promise;
  expect(mainCalls).toBe(8);
  expect(observer.status.backlog).toBeGreaterThan(0);
  second.resolve();
  await prompt;
  await observer.finishOwnedTurn();
  expect(observer.status.backlog).toBe(0);
  expect(reviews).toBe(3);
});

it("prioritizes consultation after the active Review and promptly cancels queued asks", async () => {
  const reviewStarted = Promise.withResolvers<void>();
  const releaseReview = Promise.withResolvers<void>();
  const consultationStarted = Promise.withResolvers<void>();
  const releaseConsultation = Promise.withResolvers<void>();
  const privatePrompts: string[] = [];
  const order: string[] = [];
  let reviews = 0;
  globalThis.advisorObserverTest = {
    stream(model, context) {
      if (!isPrivate(context)) return sendDone(makeMessage(model));
      const prompt = JSON.stringify(context.messages.at(-1));
      privatePrompts.push(prompt);
      if (prompt.includes("Consultation request")) {
        order.push("consultation-start");
        consultationStarted.resolve();
        const done = releaseConsultation.promise.then(() => {
          order.push("consultation-end");
        });
        return sendDone(makeMessage(model, "Inspect the shared seam."), done);
      }
      const review = ++reviews;
      order.push(`review-${review}-start`);
      const msg = makeMessage(model, "Done", reportCall(`report-${review}`, { severity: "none" }));
      if (review === 1) {
        reviewStarted.resolve();
        return sendDone(
          msg,
          releaseReview.promise.then(() => {
            order.push("review-1-end");
          }),
        );
      }
      order.push(`review-${review}-end`);
      return sendDone(msg);
    },
  };
  const session = await activeFixture();
  const observer = new AdvisorObserver(
    session,
    { ...readAdvisorSettings(session).settings, enabled: true, catchUpThreshold: "off" },
    "interactive",
  );
  onTestFinished(() => observer.dispose());

  await session.prompt("First completed step");
  await reviewStarted.promise;
  await session.prompt("Second completed step");
  const cancellation = new AbortController();
  const cancelled = observer.consult("Cancel this queued ask", cancellation.signal);
  cancellation.abort(new Error("User stopped the queued ask"));
  await expect(cancelled).rejects.toThrow("User stopped the queued ask");
  expect(order).toEqual(["review-1-start"]);

  const answer = observer.consult("Which seam should I inspect?");
  releaseReview.resolve();
  await consultationStarted.promise;
  expect(observer.status).toMatchObject({ state: "consulting", backlog: 1 });
  releaseConsultation.resolve();
  await expect(answer).resolves.toBe("Inspect the shared seam.");
  await expect.poll(() => observer.status.backlog).toBe(0);

  expect(order).toEqual([
    "review-1-start",
    "review-1-end",
    "consultation-start",
    "consultation-end",
    "review-2-start",
    "review-2-end",
  ]);
  expect(privatePrompts[1]).toContain("Second completed step");
  expect(privatePrompts[1]).toContain("Which seam should I inspect?");
  expect(privatePrompts[1]).not.toContain("First completed step");
});

it("re-seeds with a changed seedBudgetTokens and keeps each Advisor context a stable prefix", async () => {
  const privateRequests: PrivateRequest[] = [];
  globalThis.advisorObserverTest = longSessionStream({ "Original request": 40 }, privateRequests);
  const session = await activeFixture();
  await session.prompt("Original request: refactor the parser.");
  const config = {
    ...readAdvisorSettings(session).settings,
    enabled: true,
    catchUpThreshold: 1,
    seedBudgetTokens: 12_000,
  };
  const observer = new AdvisorObserver(session, config, "headless-root");
  globalThis.advisorObserverTest.settled = () => observer.settled();
  onTestFinished(() => observer.dispose());
  await session.prompt("First");
  await session.prompt("Second");
  observer.configure({ ...config, seedBudgetTokens: 4_000 });
  await session.prompt("Third");
  await session.prompt("Fourth");
  expect(observer.status.lastError).toBeNull();
  const [first, second, third, fourth] = privateRequests.map(seedPayload);
  expect(privateRequests).toHaveLength(4);
  expect(first?.tokens).toBeLessThanOrEqual(12_000);
  expect(second?.header).toContain("Incremental update.");
  expect(third?.tokens).toBeLessThanOrEqual(4_000);
  expect(fourth?.header).toContain("Incremental update.");
  expectPrefix(privateRequests[1], privateRequests[0]);
  expectPrefix(privateRequests[3], privateRequests[2]);
  expect(privateRequests[2]?.messages).toHaveLength(1);
});
