import { readFile, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vite-plus/test";
import { FakeProvider } from "./fixtures/fake-provider.js";
import { createSecretHarness, keys, reply, toolCalls } from "./fixtures/secret-harness.js";

describe("Secret Request and Secret References", () => {
  it("resolves a Secret in tool arguments and redacts output while never leaking it to requests, session, or frames", async () => {
    const value = "sk-opencode-71c2e9aa";
    const harness = await createSecretHarness({ dialogs: [[keys.paste(value), keys.enter]] });
    harness.responses.push(
      toolCalls(["secret_ask", { names: ["OPENCODE_API_KEY"], reason: "Deploy" }, "call-ask"]),
      toolCalls(["echo", { text: "key={{secret:OPENCODE_API_KEY}}" }, "call-echo"]),
      reply("Done."),
    );
    await harness.session.prompt("Use my OpenCode key.");

    expect(harness.received).toEqual([{ tool: "echo", args: { text: `key=${value}` } }]);
    expect(harness.resultText("call-echo")).toBe("echo: key={{secret:OPENCODE_API_KEY}}");
    expect(harness.result("call-echo")).toMatchObject({
      details: { text: "key={{secret:OPENCODE_API_KEY}}" },
    });
    expect(harness.requests.join("\n")).not.toContain(value);
    expect(await harness.sessionFileText()).not.toContain(value);
    expect(harness.frames.flat().join("\n")).not.toContain(value);
  });

  it("exports a Secret as $PI_SECRET_NAME to bash and redacts it from command output", async () => {
    const value = "pw-bash-0d81f4c6";
    const harness = await createSecretHarness({
      builtinTools: true,
      dialogs: [[keys.paste(value), keys.enter]],
    });
    harness.responses.push(
      toolCalls(["secret_ask", { names: ["DB_PASSWORD"] }, "call-ask"]),
      toolCalls(["bash", { command: 'printf "pw=%s" "$PI_SECRET_DB_PASSWORD"' }, "call-bash"]),
      reply("Done."),
    );
    await harness.session.prompt("Check the database password.");

    expect(harness.resultText("call-bash")).toBe("pw={{secret:DB_PASSWORD}}");
    expect(harness.requests.join("\n")).not.toContain(value);
    expect(await harness.sessionFileText()).not.toContain(value);
  });

  it.each([
    ["unheld placeholder", "{{secret:NEVER_PROVIDED}}", "does not hold"],
    ["unheld shell expansion", "curl -u ${PI_SECRET_NEVER_PROVIDED:-none}", "does not hold"],
    ["malformed reference", "{{secret:lower-case}}", "not a valid Secret Reference"],
  ])("blocks a tool call containing %s", async (_kind, text, expected) => {
    const harness = await createSecretHarness();
    harness.responses.push(toolCalls(["echo", { text }, "call-echo"]), reply("Done."));
    await harness.session.prompt("Go.");

    expect(harness.received).toEqual([]);
    expect(harness.resultText("call-echo")).toContain(expected);
  });

  it("passes escaped references and bare prefixes through literally without blocking", async () => {
    const harness = await createSecretHarness();
    harness.responses.push(
      toolCalls([
        "echo",
        {
          text: 'Use \\{{secret:NAME}}, $\\PI_SECRET_NAME, "\\$PI_SECRET_X", and env | grep PI_SECRET_',
        },
        "call-echo",
      ]),
      reply("Done."),
    );
    await harness.session.prompt("Document the syntax.");

    expect(harness.received).toEqual([
      {
        tool: "echo",
        args: {
          text: 'Use {{secret:NAME}}, $PI_SECRET_NAME, "\\$PI_SECRET_X", and env | grep PI_SECRET_',
        },
      },
    ]);
  });

  it("redacts a regular full output file, but never rewrites through a symbolic link", async () => {
    const value = "spilled-secret-91f0e2";
    const harness = await createSecretHarness({ dialogs: [[keys.paste(value), keys.enter]] });
    const regular = join(harness.dir, "full-output.log");
    const target = join(harness.dir, "user-file.env");
    const link = join(harness.dir, "full-output-link.log");
    await writeFile(target, "");
    await symlink(target, link);

    harness.responses.push(
      toolCalls(["secret_ask", { names: ["SPILLED"] }, "call-ask"]),
      toolCalls(["spill", { text: "line\n{{secret:SPILLED}}\n", path: regular }, "call-regular"]),
      toolCalls(["spill", { text: "TOKEN={{secret:SPILLED}}", path: link }, "call-link"]),
      reply("Done."),
    );
    await harness.session.prompt("Spill.");

    expect(await readFile(regular, "utf8")).toBe("line\n{{secret:SPILLED}}\n");
    expect(await readFile(target, "utf8")).toBe(`TOKEN=${value}`);
  });

  it("withholds a tool result it cannot inspect for Secret values", async () => {
    const harness = await createSecretHarness({
      dialogs: [[keys.paste("any-held-value-4242"), keys.enter]],
    });
    harness.responses.push(
      toolCalls(["secret_ask", { names: ["ANY_HELD"] }, "call-ask"]),
      toolCalls(["unreadable", {}, "call-unreadable"]),
      reply("Done."),
    );
    await harness.session.prompt("Run it.");

    expect(harness.result("call-unreadable")).toMatchObject({ isError: true, details: {} });
    expect(harness.resultText("call-unreadable")).toMatch(
      /^Pi Secret could not check this tool result/,
    );
  });

  it("shares a root Secret with a headless Child Agent, which cannot prompt or forget it", async () => {
    const value = "root-held-c0ffee11";
    const root = await createSecretHarness({ dialogs: [[keys.paste(value), keys.enter]] });
    root.responses.push(toolCalls(["secret_ask", { names: ["ROOT_HELD"] }, "call-ask"]));
    await root.session.prompt("Ask.");

    const child = await createSecretHarness({ headless: true });
    child.responses.push(
      toolCalls(["secret_ask", { names: ["HEADLESS"] }, "call-headless"]),
      toolCalls(["echo", { text: "{{secret:ROOT_HELD}}" }, "call-echo"]),
      toolCalls(["secret_forget", { names: ["ROOT_HELD"] }, "call-forget"]),
      reply("Done."),
    );
    await child.session.prompt("Use it.");

    expect(child.result("call-headless")).toMatchObject({ isError: true });
    expect(child.received).toEqual([{ tool: "echo", args: { text: value } }]);
    expect(child.resultText("call-echo")).toBe("echo: {{secret:ROOT_HELD}}");
    expect(child.result("call-forget")).toMatchObject({
      details: { secrets: [{ name: "ROOT_HELD", status: "not_held" }] },
    });
  });
});

describe("provider requests and prompt cache", () => {
  it("redacts held values pasted later while leaving earlier sent messages untouched so the cached prefix survives", async () => {
    const value = "deploy-user@example.com";
    const locator = "fake://Dev/Deploy/username";
    const harness = await createSecretHarness({
      providers: [new FakeProvider({ [locator]: value })],
      dialogs: [[keys.enter]],
    });
    await harness.session.prompt(`The deploy account is ${value}.`);
    harness.responses.push(
      toolCalls(["secret_ask_grant", { grants: [{ name: "DEPLOY_USER", locator }] }, "call-grant"]),
      toolCalls(["echo", { text: "user={{secret:DEPLOY_USER}}" }, "call-echo"]),
      reply("Done."),
    );
    await harness.session.prompt("Grant it.");
    await harness.session.prompt(`Was it ${value}?`);

    for (const [index, earlier] of harness.requestMessages.slice(0, -1).entries()) {
      expect(harness.requestMessages[index + 1]?.slice(0, earlier.length)).toEqual(earlier);
    }
    const last = JSON.stringify(harness.requestMessages.at(-1));
    expect(last).toContain(`The deploy account is ${value}.`);
    expect(last).toContain("echo: user={{secret:DEPLOY_USER}}");
    expect(last).toContain("Was it {{secret:DEPLOY_USER}}?");
  });

  it("leaves system prompt updates untouched while redacting conversation messages", async () => {
    const value = "prompt-quoted-4f1d";
    let prompt = "Standing instructions: finish the user's task.";
    const harness = await createSecretHarness({
      dialogs: [[keys.paste(value), keys.enter]],
      systemPrompt: () => prompt,
    });
    harness.responses.push(
      toolCalls(["secret_ask", { names: ["STAGING"] }, "call-ask"]),
      reply("Stored."),
    );
    await harness.session.prompt("Store my token.");
    prompt = `Standing instructions: the staging token is ${value}.`;
    await harness.session.reload();
    await harness.session.prompt(`It is ${value}.`);

    const messages = harness.requestMessages.at(-1) ?? [];
    const system = messages.filter((message) => message.role === "system");
    const conversation = messages.filter((message) => message.role !== "system");
    expect(system).toHaveLength(1);
    expect(JSON.stringify(system)).toContain(`the staging token is ${value}.`);
    expect(JSON.stringify(conversation)).toContain("It is {{secret:STAGING}}.");
    expect(JSON.stringify(conversation)).not.toContain(value);
  });
});
