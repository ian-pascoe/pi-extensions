import { expect, it } from "vite-plus/test";
import {
  contentText,
  createAssistantMessageEventStream,
  fauxAssistantMessage,
} from "@earendil-works/pi-ai";
import { reply, toolCall } from "../../pi-context-management/test/sdk-harness.js";
import { fixture, response } from "./fixtures/advisor-runtime.js";

it("returns enabled main-agent consultation as a tool result and fails fast once paused", async () => {
  const privatePrompts: string[] = [];
  const privateToolNames: string[][] = [];
  const questions = ["What risk should I check first?"];
  let failConsultation = false;
  let consultationRequests = 0;
  globalThis.advisorObserverTest = {
    stream(model, context, options) {
      const privateRole = context.tools?.some((tool) => tool.name === "advisor_report") ?? false;
      const prompt = contentText(
        context.messages.findLast((message) => message.role === "user")?.content ?? "",
      );
      if (privateRole) {
        privatePrompts.push(prompt);
        privateToolNames.push((context.tools ?? []).map((tool) => tool.name));
        if (prompt.includes("Consultation request")) {
          consultationRequests++;
          if (failConsultation) {
            const stream = createAssistantMessageEventStream();
            const error = {
              ...fauxAssistantMessage(""),
              api: model.api,
              provider: model.provider,
              model: model.id,
              stopReason: "error" as const,
              errorMessage: "Offline consultation failure",
            };
            queueMicrotask(() => stream.push({ type: "error", reason: "error", error }));
            return stream;
          }
          return response(model, reply("Check the cancellation path first."), options);
        }
        return response(model, toolCall("advisor_report", { severity: "none" }), options);
      }
      const question = questions.shift();
      return response(
        model,
        question
          ? toolCall("advisor_ask", { message: question }, `ask-${question}`)
          : reply("Main task complete"),
        options,
      );
    },
  };
  const { session } = await fixture();

  await session.prompt("Ask for a second opinion before finishing.");
  expect(
    session.messages.find(
      (message) => message.role === "toolResult" && message.toolName === "advisor_ask",
    ),
  ).toMatchObject({
    isError: false,
    content: [{ type: "text", text: "Check the cancellation path first." }],
  });
  expect(privateToolNames.every((names) => !names.includes("advisor_ask"))).toBe(true);
  expect(
    session.messages.filter(
      (message) => message.role === "custom" && message.customType === "pi-advisor",
    ),
  ).toEqual([]);
  expect(privatePrompts[0]).toContain("What risk should I check first?");
  expect(
    privatePrompts.some(
      (prompt) =>
        prompt.includes("advisor_ask") && prompt.includes("Check the cancellation path first."),
    ),
  ).toBe(true);

  failConsultation = true;
  questions.push("Can you verify another risk?");
  await session.prompt("Ask again after the first consultation.");
  expect(
    session.messages.findLast(
      (message) => message.role === "toolResult" && message.toolName === "advisor_ask",
    ),
  ).toMatchObject({ isError: true });

  const requestsBeforePausedCall = consultationRequests;
  questions.push("Can you answer while paused?");
  await session.prompt("Try the paused Advisor.");
  const pausedResult = session.messages.findLast(
    (message) => message.role === "toolResult" && message.toolName === "advisor_ask",
  );
  expect(pausedResult).toMatchObject({ isError: true });
  expect(JSON.stringify(pausedResult)).toContain("Advisor is paused: Offline consultation failure");
  expect(consultationRequests).toBe(requestsBeforePausedCall);
});
