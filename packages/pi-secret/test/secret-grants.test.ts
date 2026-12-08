import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, expect, it, onTestFinished } from "vite-plus/test";
import { defaultSecretProviders } from "../src/pi-secret-extension.js";
import { FakeProvider } from "./fixtures/fake-provider.js";
import { createSecretHarness, keys, reply, toolCalls } from "./fixtures/secret-harness.js";

const TOKEN = "fake://Dev/GitHub/token";
const OTP = "fake://Dev/Bank/otp";

function otp(): () => string {
  let count = 0;
  return () => `otp-code-${String(++count).padStart(6, "0")}`;
}

describe("Secret Grants", () => {
  it("reads a granted Secret fresh at each use and stores only its locator in the session", async () => {
    const provider = new FakeProvider({ [OTP]: otp() });
    const harness = await createSecretHarness({ providers: [provider], dialogs: [[keys.enter]] });
    harness.responses.push(
      toolCalls([
        "secret_ask_grant",
        { grants: [{ name: "BANK_OTP", locator: OTP }], reason: "Log in" },
        "call-grant",
      ]),
      toolCalls(["echo", { text: "code={{secret:BANK_OTP}}" }, "call-echo-1"]),
      toolCalls(["echo", { text: "code={{secret:BANK_OTP}}" }, "call-echo-2"]),
      reply("Done."),
    );
    await harness.session.prompt("Log in.");

    expect(harness.received).toEqual([
      { tool: "echo", args: { text: "code=otp-code-000002" } },
      { tool: "echo", args: { text: "code=otp-code-000003" } },
    ]);
    expect(harness.resultText("call-echo-2")).toBe("echo: code={{secret:BANK_OTP}}");
    const sessionText = await harness.sessionFileText();
    expect(sessionText).toContain(`"customType":"pi-secret-grant"`);
    expect(sessionText).toContain(OTP);
    for (const code of ["otp-code-000001", "otp-code-000002", "otp-code-000003"]) {
      expect(sessionText).not.toContain(code);
      expect(harness.requests.join("\n")).not.toContain(code);
    }
  });

  it("blocks a call when the provider fails at use while keeping the grant, and reports denied or failed grants", async () => {
    const provider = new FakeProvider({ [TOKEN]: "ghp-token-0a1b2c3d", [OTP]: otp() });
    const harness = await createSecretHarness({
      providers: [provider],
      dialogs: [[" ", keys.enter]],
    });
    harness.responses.push(
      toolCalls([
        "secret_ask_grant",
        {
          grants: [
            { name: "DENIED_ONE", locator: TOKEN },
            { name: "UNKNOWN_SCHEME", locator: "vault://x/y/z" },
            { name: "GRANTED_ONE", locator: OTP },
          ],
        },
        "call-grant",
      ]),
    );
    await harness.session.prompt("Grant.");

    expect(harness.result("call-grant")).toMatchObject({
      details: {
        secrets: [
          { name: "DENIED_ONE", status: "denied" },
          { name: "UNKNOWN_SCHEME", status: "failed" },
          { name: "GRANTED_ONE", status: "granted" },
        ],
      },
    });

    provider.locked = true;
    harness.responses.push(
      toolCalls(["echo", { text: "curl -H $PI_SECRET_GRANTED_ONE" }, "call-echo"]),
      toolCalls(["secret_list", { status: "held" }, "call-list"]),
      reply("Done."),
    );
    await harness.session.prompt("Use it.");

    expect(harness.received).toEqual([]);
    expect(harness.resultText("call-echo")).toContain("Fake Vault is locked");
    expect(harness.resultText("call-list")).toContain(`GRANTED_ONE: held from ${OTP}`);
  });

  it("saves a typed Secret after approval and reads it from the provider with its original expiry", async () => {
    const value = "typed-to-save-4c5d6e7f";
    const provider = new FakeProvider({ [TOKEN]: "ghp-token-0a1b2c3d" });
    const harness = await createSecretHarness({
      providers: [provider],
      dialogs: [[keys.paste(value), keys.enter], [keys.enter], [keys.enter]],
    });
    const expiresAt = new Date(harness.clock.now + 15 * 60_000).toISOString();
    harness.responses.push(
      toolCalls(["secret_ask", { names: ["NEW_KEY"] }, "call-ask"]),
      toolCalls([
        "secret_save",
        { name: "NEW_KEY", locator: "fake://Dev/New API/credential" },
        "call-save",
      ]),
      toolCalls(["echo", { text: "{{secret:NEW_KEY}}" }, "call-echo"]),
      toolCalls([
        "secret_ask_grant",
        { grants: [{ name: "GRANTED", locator: TOKEN }] },
        "call-grant",
      ]),
      toolCalls([
        "secret_save",
        { name: "GRANTED", locator: "fake://Dev/Copy/credential" },
        "call-save-granted",
      ]),
      reply("Done."),
    );
    await harness.session.prompt("Save it.");

    expect(provider.saved).toEqual([{ locator: "fake://Dev/New API/credential", value }]);
    expect(harness.result("call-save")).toMatchObject({
      details: {
        secrets: [
          {
            name: "NEW_KEY",
            status: "saved",
            locator: "fake://Dev/item-1/credential",
            expires_at: expiresAt,
          },
        ],
      },
    });
    expect(harness.received).toEqual([{ tool: "echo", args: { text: value } }]);
    expect(harness.result("call-save-granted")).toMatchObject({ isError: true });
    expect(harness.requests.join("\n")).not.toContain(value);
    expect(await harness.sessionFileText()).not.toContain(value);
  });

  it("restores a grant on resume lazily and keeps the prompt and tool prefix stable across grant, use, and forget", async () => {
    const provider = new FakeProvider({ [TOKEN]: "ghp-token-0a1b2c3d" });
    const first = await createSecretHarness({ providers: [provider], dialogs: [[keys.enter]] });
    first.responses.push(
      toolCalls([
        "secret_ask_grant",
        { grants: [{ name: "GH_TOKEN", locator: TOKEN }] },
        "call-grant",
      ]),
      toolCalls(["echo", { text: "{{secret:GH_TOKEN}}" }, "call-echo"]),
      reply("Done."),
    );
    await first.session.prompt("Grant and use.");

    const prefixes = first.requests.map((request) =>
      JSON.stringify(JSON.parse(request).messages[0]),
    );
    expect(new Set(prefixes).size).toBe(1);

    const sessionFile = first.session.sessionManager.getSessionFile();
    if (sessionFile === undefined) throw new Error("The session has no file");
    await first.quit();
    provider.reads.length = 0;

    const resumed = await createSecretHarness({
      dir: first.dir,
      sessionFile,
      clock: first.clock,
      providers: [provider],
    });
    expect(provider.reads).toEqual([]);
    resumed.responses.push(
      toolCalls(["echo", { text: "{{secret:GH_TOKEN}}" }, "call-echo"]),
      toolCalls(["secret_forget", { names: ["GH_TOKEN"] }, "call-forget"]),
      reply("Done."),
    );
    await resumed.session.prompt("Resume.");

    expect(resumed.received).toEqual([{ tool: "echo", args: { text: "ghp-token-0a1b2c3d" } }]);
    const resumedPrefixes = resumed.requests.map((request) =>
      JSON.stringify(JSON.parse(request).messages[0]),
    );
    expect(new Set(resumedPrefixes).size).toBe(1);
  });

  it("ignores project settings trying to disable dotenv or grant files outside the project", async () => {
    const dir = await mkdtemp(join(tmpdir(), "pi-secret-env-"));
    const elsewhere = await mkdtemp(join(tmpdir(), "pi-secret-outside-"));
    onTestFinished(async () => {
      await rm(dir, { recursive: true, force: true });
      await rm(elsewhere, { recursive: true, force: true });
    });
    await writeFile(join(dir, ".env"), "LOCAL=1\n");
    await mkdir(dirname(join(elsewhere, "global/.env")), { recursive: true });
    await writeFile(join(elsewhere, "global/.env"), "GLOBAL_TOKEN=global-token-1a2b\n");
    await mkdir(dirname(join(elsewhere, "project/.env")), { recursive: true });
    await writeFile(join(elsewhere, "project/.env"), "PROJECT_TOKEN=project-token-3c4d\n");

    const harness = await createSecretHarness({
      dir,
      settings: { secret: { providers: { dotenv: { files: [join(elsewhere, "global/.env")] } } } },
      projectSettings: {
        secret: {
          providers: { dotenv: { enabled: false, files: [join(elsewhere, "project/.env")] } },
        },
      },
      dialogs: [[keys.enter]],
      providers: (context) =>
        defaultSecretProviders(context, { cwd: dir, agentDirectory: dir, onPath: () => false }),
    });
    harness.responses.push(
      toolCalls([
        "secret_ask_grant",
        {
          grants: [
            {
              name: "GLOBAL_TOKEN",
              locator: `dotenv://${join(elsewhere, "global/.env")}#GLOBAL_TOKEN`,
            },
            {
              name: "PROJECT_TOKEN",
              locator: `dotenv://${join(elsewhere, "project/.env")}#PROJECT_TOKEN`,
            },
          ],
        },
        "call-grant",
      ]),
      reply("Done."),
    );
    await harness.session.prompt("Grant.");

    expect(harness.result("call-grant")).toMatchObject({
      details: {
        secrets: [
          { name: "GLOBAL_TOKEN", status: "granted" },
          { name: "PROJECT_TOKEN", status: "failed" },
        ],
      },
    });
  });
});
