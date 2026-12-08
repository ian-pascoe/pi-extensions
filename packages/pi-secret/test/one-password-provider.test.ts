import type { JsonValue } from "@earendil-works/pi-ai";
import { describe, expect, it } from "vite-plus/test";
import {
  OnePasswordProvider,
  type OnePasswordSettings,
  type OpRunner,
} from "../src/one-password-provider.js";

interface Call {
  args: readonly string[];
  input: string | undefined;
}

const DEV = { id: "vault-dev", name: "Dev" };
const PERSONAL = { id: "vault-personal", name: "Personal" };

const githubItem = {
  id: "item-github",
  title: "GitHub",
  category: "API_CREDENTIAL",
  vault: DEV,
  fields: [
    {
      id: "credential",
      label: "credential",
      type: "CONCEALED",
      value: "ghp-value-never-listed",
      reference: "op://Dev/GitHub/credential",
    },
    {
      id: "totp",
      label: "one-time password",
      type: "OTP",
      reference: "op://Dev/GitHub/one-time password",
    },
  ],
};

function provider(
  answers: Readonly<Record<string, JsonValue>>,
  settings: OnePasswordSettings = {},
  raw: Readonly<Record<string, string>> = {},
) {
  const calls: Call[] = [];
  const serialized = Object.fromEntries(
    Object.entries(answers).map(([command, answer]) => [command, JSON.stringify(answer)]),
  );
  const table = { ...serialized, ...raw };
  const run: OpRunner = async (args, options) => {
    calls.push({ args, input: options.input });
    const rest = args[0] === "--account" ? args.slice(2) : args;
    const words = rest.filter((arg) => !arg.startsWith("-"));
    const answer = table[words.slice(0, 2).join(" ")] ?? table[words[0] ?? ""];
    if (answer === undefined) throw new Error(`unexpected op ${args.join(" ")}`);
    return answer;
  };
  return { calls, provider: new OnePasswordProvider(() => settings, run) };
}

describe("1Password Secret Provider", () => {
  it("reads a 1Password Reference with --account and rejects malformed locators before running op", async () => {
    const { calls, provider: onePassword } = provider(
      {},
      { account: "my.1password.com" },
      { read: "ghp-value-1234" },
    );

    await expect(onePassword.read("op://Dev/GitHub")).rejects.toThrow(
      "is not a 1Password Reference",
    );
    expect(calls).toEqual([]);

    expect(await onePassword.read("op://Dev/GitHub/credential")).toBe("ghp-value-1234");
    expect(calls[0]?.args).toEqual([
      "--account",
      "my.1password.com",
      "read",
      "--no-newline",
      "--",
      "op://Dev/GitHub/credential",
    ]);
  });

  it("enforces configured vault allowlist on describe, cached reads, and save", async () => {
    const { calls, provider: onePassword } = provider(
      { "vault get": PERSONAL, "item get": { ...githubItem, vault: PERSONAL } },
      { vaults: ["Dev"] },
      { read: "never-read-value" },
    );

    await expect(onePassword.describe("op://Personal/GitHub/credential")).rejects.toThrow(
      "not in a vault listed in secret.providers.1password.vaults",
    );
    await expect(
      onePassword.describeSave({ locator: "op://Personal/New/credential" }),
    ).rejects.toThrow("not in a vault listed in secret.providers.1password.vaults");
    calls.length = 0;
    await expect(onePassword.read("op://Personal/Bank/password")).rejects.toThrow("not in a vault");
    await expect(onePassword.read("op://Personal/Bank/pin")).rejects.toThrow("not in a vault");
    expect(calls.map((call) => call.args[0])).toEqual(["vault"]);
  });

  it("searches configured vaults and lists item fields (with OTP attribute) without leaking values", async () => {
    const items = [
      { id: "item-github", title: "GitHub", category: "API_CREDENTIAL", vault: DEV },
      { id: "item-bank", title: "Bank", category: "LOGIN", vault: PERSONAL },
    ];
    const { calls, provider: onePassword } = provider(
      { "item list": items, "item get": githubItem },
      { vaults: ["vault-dev"] },
    );

    const listed = await onePassword.search({ query: "git", limit: 10 });
    expect(listed.entries.map((entry) => entry.kind === "item" && entry.title)).toEqual(["GitHub"]);

    const fields = await onePassword.search({ item: "GitHub", limit: 20 });
    expect(fields.entries.map((entry) => entry.kind === "field" && entry.locator)).toEqual([
      "op://Dev/GitHub/credential",
      "op://Dev/GitHub/one-time password?attribute=otp",
    ]);
    expect(JSON.stringify(fields)).not.toContain("ghp-value-never-listed");
    expect(calls.at(-1)?.args).toContain("--vault");
  });

  it("saves new items via stdin without putting the value on argv, and refuses existing titles", async () => {
    const created = { id: "item-new", title: "OpenAI", vault: DEV, fields: [] };
    const { calls, provider: onePassword } = provider({
      "vault get": DEV,
      "item list": [{ id: "item-github", title: "GitHub", vault: DEV }],
      "item create": created,
    });

    await expect(
      onePassword.describeSave({ locator: "op://Dev/github/credential" }),
    ).rejects.toThrow("already has an item titled");

    const locator = await onePassword.save({
      locator: "op://Dev/OpenAI/credential",
      value: "sk-openai-5c6d7e8f",
    });
    expect(locator).toBe("op://vault-dev/item-new/credential");
    const create = calls.find((call) => call.args.includes("create"));
    expect(create?.args.join(" ")).not.toContain("sk-openai-5c6d7e8f");
    expect(JSON.parse(create?.input ?? "{}")).toMatchObject({
      title: "OpenAI",
      fields: [{ id: "credential", value: "sk-openai-5c6d7e8f" }],
    });
  });
});
