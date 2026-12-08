import { expect, it } from "vite-plus/test";
import type { Context } from "@earendil-works/pi-ai";
import { reply, toolCall } from "../../pi-context-management/test/sdk-harness.js";
import { fixture, response } from "./fixtures/advisor-runtime.js";

it("invalidates unconsumed Advisor steering on disable without removing unrelated user steering", async () => {
  const secondRequest = Promise.withResolvers<void>();
  const releaseSecond = Promise.withResolvers<void>();
  let mainCalls = 0;
  const seenUserSteering: string[] = [];
  globalThis.advisorObserverTest = {
    stream(model, context, options) {
      if (context.tools?.some((tool) => tool.name === "advisor_report"))
        return response(
          model,
          toolCall("advisor_report", {
            findings: [
              { severity: "blocker", message: "Stale queued finding", evidence: { quote: "Done" } },
            ],
          }),
          options,
        );
      mainCalls++;
      if (JSON.stringify(context.messages).includes("Unrelated user instruction"))
        seenUserSteering.push("received");
      if (mainCalls === 1)
        return response(
          model,
          toolCall("read", { path: "/missing-advisor-fixture-file" }),
          options,
        );
      if (mainCalls === 2) {
        secondRequest.resolve();
        return response(model, reply("Done"), options, releaseSecond.promise);
      }
      return response(model, reply("Done"), options);
    },
  };
  const { session, cleanupGates } = await fixture();
  cleanupGates.push(releaseSecond.resolve);
  const pending = session.prompt("Observed task");
  await secondRequest.promise;
  await expect.poll(() => session.agent.hasQueuedMessages()).toBe(true);
  await session.steer("Unrelated user instruction");
  await session.prompt("/advisor off");
  releaseSecond.resolve();
  await pending;
  expect(
    session.messages.filter(
      (message) => message.role === "custom" && message.customType === "pi-advisor",
    ),
  ).toEqual([]);
  expect(seenUserSteering).not.toEqual([]);
  expect(mainCalls).toBe(3);
});

it("rejects abandoned-branch findings before later session_tree handlers receive the event", async () => {
  const reviewStarted = Promise.withResolvers<void>();
  const releaseReview = Promise.withResolvers<void>();
  const treeEntered = Promise.withResolvers<void>();
  const releaseTree = Promise.withResolvers<void>();
  globalThis.advisorObserverTest = {
    stream(model, context, options) {
      if (!context.tools?.some((tool) => tool.name === "advisor_report"))
        return response(model, reply("Done"), options);
      reviewStarted.resolve();
      return response(
        model,
        toolCall("advisor_report", {
          findings: [
            {
              severity: "blocker",
              message: "Abandoned-branch finding",
              evidence: { quote: "Done" },
            },
          ],
        }),
        options,
        releaseReview.promise,
      );
    },
  };
  const { session, cleanupGates } = await fixture({ enabled: false });
  cleanupGates.push(releaseReview.resolve, releaseTree.resolve);
  globalThis.advisorReviewRegression.tree = async () => {
    treeEntered.resolve();
    await releaseTree.promise;
  };
  await session.prompt("Kept task");
  const target = session.sessionManager.getLeafId();
  if (!target) throw new Error("Missing native target leaf");
  await session.prompt("/advisor on");
  const pending = session.prompt("Abandoned task");
  await reviewStarted.promise;
  await expect.poll(() => session.isStreaming).toBe(false);
  const navigating = session.navigateTree(target, { summarize: false });
  await treeEntered.promise;
  releaseReview.resolve();
  await pending;
  const findings = session.sessionManager
    .getBranch()
    .filter((entry) => entry.type === "custom_message" && entry.customType === "pi-advisor");
  releaseTree.resolve();
  await navigating;
  expect(findings).toEqual([]);
});

/** The loaded extension, not a hand-built observer: Pi emits `model_select` on `setModel`. */
it.each([
  { name: "own model keeps", advisor: { model: "observer-fixture/priced" }, incremental: true },
  { name: "inherited model reseeds", advisor: {}, incremental: false },
])(
  "$name the Advisor Session across an observed model change through the extension",
  async ({ advisor, incremental }) => {
    const requests: Context[] = [];
    const advisorModels: string[] = [];
    globalThis.advisorObserverTest = {
      stream(model, context, options) {
        const privateRole = context.tools?.some((tool) => tool.name === "advisor_report");
        if (privateRole) {
          requests.push(structuredClone(context));
          advisorModels.push(model.id);
        }
        return response(
          model,
          privateRole ? toolCall("advisor_report", { findings: [] }) : reply("Done"),
          options,
        );
      },
    };
    const { session } = await fixture({ advisor });
    await session.prompt("First request");
    const alternate = session.modelRuntime.getModel("observer-fixture", "alternate");
    if (!alternate) throw new Error("Missing alternate fixture model");
    await session.setModel(alternate);
    await session.prompt("Second request");
    await expect.poll(() => requests.length).toBe(2);
    const text = (request: Context | undefined) => JSON.stringify(request?.messages.at(-1));
    if (incremental) {
      expect(advisorModels).toEqual(["priced", "priced"]);
      expect(text(requests[1])).toContain("Incremental update.");
      expect(requests[1]?.systemPrompt).toBe(requests[0]?.systemPrompt);
      expect(requests[1]?.messages.slice(0, requests[0]?.messages.length)).toEqual(
        requests[0]?.messages,
      );
    } else {
      expect(advisorModels).toEqual(["model", "alternate"]);
      expect(text(requests[1])).not.toContain("Incremental update.");
      expect(requests[1]?.messages).toHaveLength(1);
    }
  },
);
