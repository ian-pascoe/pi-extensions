import { fauxAssistantMessage, fauxToolCall, type Message } from "@earendil-works/pi-ai";
import { initTheme, type ExtensionFactory } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { afterEach, beforeAll, describe, expect, test } from "vite-plus/test";
import { EXIT_NOTIFICATION_TYPE } from "../src/exit-notification.js";
import { TermctrlRegistry } from "../src/termctrl-registry.js";
import { FakeDriverFactory } from "./fake-driver.js";
import { createSdkFixture, disposeSdkFixtures, settle } from "./sdk-fixture.js";

const available = { kind: "available", path: "/fake/termctrl" } as const;

function toolResultText(messages: readonly Message[], toolName: string): string {
  const result = messages.find(
    (message) => message.role === "toolResult" && message.toolName === toolName,
  );
  if (result?.role !== "toolResult") return "";
  return result.content.map((part) => (part.type === "text" ? part.text : "")).join("");
}

beforeAll(() => {
  initTheme("dark");
});

afterEach(async () => {
  await disposeSdkFixtures();
  await TermctrlRegistry.teardownForTests();
});

describe("pi-termctrl extension lifecycle", () => {
  test("an exit during an agent run reaches the agent at the end of the turn", async () => {
    const finishJob: ExtensionFactory = (pi) => {
      pi.registerTool({
        name: "finish_job",
        label: "finish_job",
        description: "Test tool: end Background job b1.",
        parameters: Type.Object({}),
        executionMode: "sequential",
        async execute() {
          TermctrlRegistry.current()?.jobExited("b1", { code: 0, signal: null });
          await new Promise((resolve) => setTimeout(resolve, 50));
          return { content: [{ type: "text", text: "ended" }], details: {} };
        },
      });
    };
    const fixture = await createSdkFixture({
      binary: available,
      createDriver: new FakeDriverFactory().create,
      extraFactories: [finishJob],
    });
    const owner = fixture.session.sessionManager.getSessionId();
    TermctrlRegistry.current()?.createJob(owner, "make", (id) => ({
      logPath: `/tmp/pi-termctrl/${id}.log`,
      stop: () => {},
      tail: () => "built",
      removeLog: async () => {},
    }));
    fixture.responses.push(
      fauxAssistantMessage(fauxToolCall("finish_job", {}), { stopReason: "toolUse" }),
      fauxAssistantMessage("Noted."),
    );
    await fixture.session.prompt("Finish the job");
    await settle(fixture.session);

    expect(fixture.turns).toHaveLength(2);
    expect(JSON.stringify(fixture.turns[1]?.messages.at(-1))).toContain(
      "Background job b1 exited with code 0",
    );
    expect(
      fixture.session.messages.filter(
        (message) => message.role === "custom" && message.customType === EXIT_NOTIFICATION_TYPE,
      ),
    ).toHaveLength(1);
  });

  test("reload keeps live entries; quit stops them and clears the registry", async () => {
    const drivers = new FakeDriverFactory();
    const fixture = await createSdkFixture({ binary: available, createDriver: drivers.create });
    fixture.responses.push(
      fauxAssistantMessage(fauxToolCall("terminal_start", { command: "python3", wait_ms: 0 }), {
        stopReason: "toolUse",
      }),
      fauxAssistantMessage("Started."),
    );
    await fixture.session.prompt("Start a REPL");
    await settle(fixture.session);
    expect(
      TermctrlRegistry.current()
        ?.entries()
        .map(({ id, state }) => [id, state]),
    ).toEqual([["t1", "running"]]);

    await fixture.session.reload();
    expect(
      TermctrlRegistry.current()
        ?.entries()
        .map(({ id, state }) => [id, state]),
    ).toEqual([["t1", "running"]]);

    await fixture.session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
    expect(drivers.terminal(0).stopCalls).toBe(1);
    expect(TermctrlRegistry.current()?.entries()).toEqual([]);
  });

  test("a steer while bash runs moves it to the background; a follow-up does not", async () => {
    const steered = await createSdkFixture();
    steered.responses.push(
      fauxAssistantMessage(fauxToolCall("bash", { command: "echo working; sleep 30" }), {
        stopReason: "toolUse",
      }),
      fauxAssistantMessage("Changing course."),
    );
    const startedAt = Date.now();
    const running = steered.session.prompt("Run the slow command");
    await new Promise((resolve) => setTimeout(resolve, 400));
    await steered.session.prompt("Actually, do something else", { streamingBehavior: "steer" });
    await running;
    await settle(steered.session);

    expect(Date.now() - startedAt).toBeLessThan(10_000);
    expect(toolResultText(steered.turns[1]?.messages ?? [], "bash")).toContain(
      "moved to the background as b1",
    );

    const followedUp = await createSdkFixture();
    followedUp.responses.push(
      fauxAssistantMessage(fauxToolCall("bash", { command: "echo working; sleep 1.2" }), {
        stopReason: "toolUse",
      }),
      fauxAssistantMessage("Done."),
      fauxAssistantMessage("Then that."),
    );
    const second = followedUp.session.prompt("Run the command");
    await new Promise((resolve) => setTimeout(resolve, 400));
    await followedUp.session.prompt("After that, one more thing", {
      streamingBehavior: "followUp",
    });
    await second;
    await settle(followedUp.session);

    const text = toolResultText(followedUp.turns[1]?.messages ?? [], "bash");
    expect(text).toContain("working");
    expect(text).not.toContain("moved to the background");
  });
});
