/**
 * Cache proofs: offline Pi sessions verifying byte-equal ordered tool definitions, system prompt,
 * and append-only transcript prefix across turns, reloads, and configurations.
 */
import { fauxAssistantMessage, fauxToolCall, type Message } from "@earendil-works/pi-ai";
import { createBashToolDefinition } from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, test } from "vite-plus/test";
import { EXIT_NOTIFICATION_TYPE } from "../src/exit-notification.js";
import { TermctrlRegistry } from "../src/termctrl-registry.js";
import { FakeDriverFactory } from "./fake-driver.js";
import {
  createSdkFixture,
  disposeSdkFixtures,
  settle,
  type CapturedTurn,
  type SdkFixture,
} from "./sdk-fixture.js";

const available = { kind: "available", path: "/fake/termctrl" } as const;

afterEach(async () => {
  await disposeSdkFixtures();
  await TermctrlRegistry.teardownForTests();
});

function serializedTools(turn: CapturedTurn): string {
  return JSON.stringify(turn.tools);
}

function systemMessageCount(messages: readonly Message[]): number {
  return messages.filter((message) => message.role === "system").length;
}

/** Assert byte-equal tools and system prompt, and an append-only transcript, across all turns. */
function expectStablePrefix(turns: readonly CapturedTurn[], minimumTurns: number): void {
  expect(turns.length, "captured turns").toBeGreaterThanOrEqual(minimumTurns);
  const [first] = turns;
  if (first === undefined) throw new Error("no captured turns");
  expect(systemMessageCount(first.messages)).toBe(1);
  for (const [index, turn] of turns.entries()) {
    if (index === 0) continue;
    const previous = turns[index - 1];
    if (previous === undefined) throw new Error("missing previous turn");
    expect(serializedTools(turn), `tools of turn ${index}`).toBe(serializedTools(first));
    expect(turn.systemPrompt, `system prompt of turn ${index}`).toBe(first.systemPrompt);
    expect(
      JSON.stringify(turn.messages.slice(0, previous.messages.length)),
      `transcript prefix of turn ${index}`,
    ).toBe(JSON.stringify(previous.messages));
    expect(systemMessageCount(turn.messages), `system messages in turn ${index}`).toBe(1);
  }
}

function toolCallTurn(name: string, args: Parameters<typeof fauxToolCall>[1]) {
  return fauxAssistantMessage(fauxToolCall(name, args), { stopReason: "toolUse" });
}

async function prompt(fixture: SdkFixture, text: string): Promise<void> {
  await fixture.session.prompt(text);
  await settle(fixture.session);
}

async function waitForTurns(fixture: SdkFixture, count: number, timeoutMs = 8_000) {
  const deadline = Date.now() + timeoutMs;
  while (fixture.turns.length < count) {
    if (Date.now() > deadline)
      throw new Error(`expected ${count} turns, saw ${fixture.turns.length}`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  await settle(fixture.session);
}

function toolNamesOf(turn: CapturedTurn | undefined): string[] {
  return (turn?.tools ?? []).map(({ name }) => name);
}

describe("prefix stability", () => {
  test("starting, reloading, and stopping a Terminal keeps tools, prompt and history byte-stable", async () => {
    const drivers = new FakeDriverFactory();
    const fixture = await createSdkFixture({ binary: available, createDriver: drivers.create });
    fixture.responses.push(
      toolCallTurn("terminal_start", { command: "python3", wait_ms: 0 }),
      fauxAssistantMessage("Started."),
      toolCallTurn("terminal_stop", { id: "t1" }),
      fauxAssistantMessage("Stopped."),
    );
    await prompt(fixture, "Start a REPL");
    expect(TermctrlRegistry.current()?.runningCount()).toBe(1);
    await fixture.session.reload();
    await prompt(fixture, "Stop it");
    expectStablePrefix(fixture.turns, 4);
    expect(drivers.terminal(0).stopCalls).toBe(1);
    expect(TermctrlRegistry.current()?.entries()).toEqual([]);
    expect(toolNamesOf(fixture.turns[0])).toEqual([
      "read",
      "bash",
      "edit",
      "write",
      "terminal_start",
      "terminal_send",
      "terminal_stop",
      "terminal_list",
      "terminal_wait",
    ]);
  });

  test("binary-missing mode, an Exit notification turn, and reload keep the prefix stable", async () => {
    const fixture = await createSdkFixture();
    fixture.responses.push(
      toolCallTurn("bash", { command: "echo working; sleep 2.3; echo done", background: true }),
      fauxAssistantMessage("Running."),
      fauxAssistantMessage("It finished."),
      fauxAssistantMessage("After reload."),
    );
    await prompt(fixture, "Start the job");
    await waitForTurns(fixture, 3);
    await fixture.session.reload();
    await prompt(fixture, "Anything else?");
    expectStablePrefix(fixture.turns, 4);
    expect(toolNamesOf(fixture.turns[0])).toEqual([
      "read",
      "bash",
      "edit",
      "write",
      "terminal_stop",
      "terminal_list",
      "terminal_wait",
    ]);
    expect(
      fixture.session.messages.find(
        (message) => message.role === "custom" && message.customType === EXIT_NOTIFICATION_TYPE,
      ),
    ).toMatchObject({
      role: "custom",
      display: true,
      details: { exits: [{ id: "b1", kind: "background_job", exit_code: 0, signal: null }] },
    });
  });

  test("replaceBash: false is stable across reload and matches a bare Pi session byte for byte", async () => {
    const fixture = await createSdkFixture({ settings: { termctrl: { replaceBash: false } } });
    fixture.responses.push(fauxAssistantMessage("One."), fauxAssistantMessage("Two."));
    await prompt(fixture, "First");
    await fixture.session.reload();
    await prompt(fixture, "Second");
    expectStablePrefix(fixture.turns, 2);
    const builtin = createBashToolDefinition(fixture.cwd);
    const bash = fixture.turns[0]?.tools.find(({ name }) => name === "bash");
    expect(JSON.stringify(bash)).toBe(
      JSON.stringify({
        name: builtin.name,
        description: builtin.description,
        parameters: builtin.parameters,
      }),
    );

    const bare = await createSdkFixture({ withTermctrl: false });
    bare.responses.push(fauxAssistantMessage("One."));
    await prompt(bare, "First");
    const [bareTurn] = bare.turns;
    if (bareTurn === undefined) throw new Error("bare session did not run");
    expect(serializedTools(bareTurn)).toBe(serializedTools(fixture.turns[0] ?? bareTurn));
    expect(bareTurn.systemPrompt.replaceAll(bare.cwd, "<cwd>")).toBe(
      fixture.turns[0]?.systemPrompt.replaceAll(fixture.cwd, "<cwd>"),
    );
  });

  test("codemode gets the typed bash background result and stays prefix-stable across reload", async () => {
    const fixture = await createSdkFixture({ codemode: true });
    fixture.responses.push(
      fauxAssistantMessage("One."),
      toolCallTurn("codemode", {
        code: 'const r = await tools.bash({ command: "echo x; sleep 30", background: true });\nawait tools.terminal_stop({ id: r.background.id });\nreturn { id: r.background.id, log: r.background.log_path, exit: r.exit_code ?? "none" };',
      }),
      fauxAssistantMessage("Done."),
      fauxAssistantMessage("Three."),
    );
    await prompt(fixture, "First");
    await prompt(fixture, "Run and stop a job from a script");
    await fixture.session.reload();
    await prompt(fixture, "After reload");
    expectStablePrefix(fixture.turns, 4);
    const codemode = fixture.turns[0]?.tools.find(({ name }) => name === "codemode");
    const bash = fixture.turns[0]?.tools.find(({ name }) => name === "bash");
    expect(`${codemode?.description ?? ""}\n${bash?.description ?? ""}`).toMatch(
      /resolves to `\{ [^`]*\bexit_code\?, [^`]*\bbackground\?: \{ id, log_path \} \}`/u,
    );
    const codemodeResult = fixture.turns[2]?.messages.find(
      (message) => message.role === "toolResult" && message.toolName === "codemode",
    );
    const text = JSON.stringify(codemodeResult?.content);
    expect(text).toContain('\\"id\\":\\"b1\\"');
    expect(text).toContain('\\"exit\\":\\"none\\"');
    expect(text).toContain(`pi-termctrl/${process.pid}-b1.log`);
  });
});
