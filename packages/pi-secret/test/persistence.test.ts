import { readFile, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vite-plus/test";
import { createSecretHarness, keys, reply, toolCalls } from "./fixtures/secret-harness.js";

type Harness = Awaited<ReturnType<typeof createSecretHarness>>;

const keyFile = (harness: Harness) => join(harness.dir, "pi-secret", "keys.json");

function sealedEntries(sessionText: string): { name: string; keyId: string }[] {
  return sessionText
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line))
    .filter((entry) => entry.customType === "pi-secret")
    .map((entry) => entry.data);
}

async function enterAndQuit(name: string, value: string) {
  const first = await createSecretHarness({ dialogs: [[keys.paste(value), keys.enter]] });
  first.responses.push(toolCalls(["secret_ask", { names: [name] }, "call-ask"]), reply("Ok."));
  await first.session.prompt("Ask.");
  const sessionFile = first.session.sessionManager.getSessionFile();
  if (sessionFile === undefined) throw new Error("The session has no file");
  const sessionText = await first.sessionFileText();
  await first.quit();
  return { first, sessionFile, sessionText };
}

async function resumeAndUse(first: Harness, sessionFile: string, name: string) {
  const resumed = await createSecretHarness({
    dir: first.dir,
    sessionFile,
    clock: first.clock,
  });
  resumed.responses.push(
    toolCalls(["echo", { text: `{{secret:${name}}}` }, "call-echo"]),
    reply("Done."),
  );
  await resumed.session.prompt("Use it.");
  return resumed;
}

describe("Secrets across sessions", () => {
  it("seals ciphertext in the session with an 0600 external key, clears env on quit, and restores before expiry", async () => {
    const value = "persist-me-0b5e9d";
    const { first, sessionFile, sessionText } = await enterAndQuit("PERSISTED", value);

    expect(sessionText).not.toContain(value);
    const [entry] = sealedEntries(sessionText);
    expect(entry).toMatchObject({ version: 1, name: "PERSISTED" });
    const storedKeys = JSON.parse(await readFile(keyFile(first), "utf8"));
    const record = storedKeys.keys[entry?.keyId ?? ""];
    expect(record).toBeDefined();
    expect(sessionText).not.toContain(record.key);
    expect((await stat(keyFile(first))).mode & 0o777).toBe(0o600);
    expect(process.env["PI_SECRET_PERSISTED"]).toBeUndefined();

    first.clock.now += 14 * 60_000;
    const resumed = await resumeAndUse(first, sessionFile, "PERSISTED");
    expect(resumed.received).toEqual([{ tool: "echo", args: { text: value } }]);
    expect(process.env["PI_SECRET_PERSISTED"]).toBe(value);
  });

  it("drops expired and forgotten Secrets, deleting expired keys", async () => {
    const { first, sessionFile } = await enterAndQuit("LAPSED", "lapse-me-7f8e9d");
    first.clock.now += 15 * 60_000;
    const resumed = await resumeAndUse(first, sessionFile, "LAPSED");

    expect(resumed.received).toEqual([]);
    expect(JSON.parse(await readFile(keyFile(first), "utf8")).keys).toEqual({});

    const active = await createSecretHarness({
      dialogs: [[keys.paste("forgotten-1a2b3c"), keys.enter]],
    });
    active.responses.push(
      toolCalls(["secret_ask", { names: ["FORGOTTEN"] }, "call-ask"]),
      toolCalls(["secret_forget", { names: ["FORGOTTEN"] }, "call-forget"]),
      reply("Ok."),
    );
    await active.session.prompt("Ask and forget.");
    expect(process.env["PI_SECRET_FORGOTTEN"]).toBeUndefined();
    const forgotFile = active.session.sessionManager.getSessionFile() ?? "";
    await active.quit();
    const afterForget = await resumeAndUse(active, forgotFile, "FORGOTTEN");
    expect(afterForget.received).toEqual([]);
  });

  it("restores intact Secrets when another sealed entry fails decryption", async () => {
    const first = await createSecretHarness({
      dialogs: [[keys.paste("damaged-1f2e3d"), keys.tab, keys.paste("intact-4c5b6a"), keys.enter]],
    });
    first.responses.push(
      toolCalls(["secret_ask", { names: ["DAMAGED", "INTACT"] }, "call-ask"]),
      reply("Ok."),
    );
    await first.session.prompt("Ask.");
    const sessionFile = first.session.sessionManager.getSessionFile() ?? "";
    const damagedKeyId = sealedEntries(await first.sessionFileText()).find(
      (data) => data.name === "DAMAGED",
    )?.keyId;
    if (damagedKeyId === undefined) throw new Error("No sealed entry for DAMAGED");
    await first.quit();

    const file = JSON.parse(await readFile(keyFile(first), "utf8"));
    file.keys[damagedKeyId].key = Buffer.alloc(32, 7).toString("base64");
    await writeFile(keyFile(first), JSON.stringify(file));
    const resumed = await createSecretHarness({ dir: first.dir, sessionFile, clock: first.clock });

    expect(process.env["PI_SECRET_INTACT"]).toBe("intact-4c5b6a");
    expect(process.env["PI_SECRET_DAMAGED"]).toBeUndefined();
    expect(resumed.notices).toHaveLength(1);
  });

  it("holds only the Secrets entered on the selected branch", async () => {
    const harness = await createSecretHarness({
      dialogs: [[keys.paste("branch-held-8b9c0d"), keys.enter]],
    });
    harness.responses.push(reply("Hello."));
    await harness.session.prompt("Hi.");
    const beforeAsk = harness.session.sessionManager.getLeafId();
    harness.responses.push(
      toolCalls(["secret_ask", { names: ["BRANCH_HELD"] }, "call-ask"]),
      reply("Ok."),
    );
    await harness.session.prompt("Ask.");
    const afterAsk = harness.session.sessionManager.getLeafId();
    if (beforeAsk === null || afterAsk === null) throw new Error("Missing session leaves");

    await harness.session.navigateTree(beforeAsk);
    expect(process.env["PI_SECRET_BRANCH_HELD"]).toBeUndefined();
    await harness.session.navigateTree(afterAsk);
    expect(process.env["PI_SECRET_BRANCH_HELD"]).toBe("branch-held-8b9c0d");
  });
});
