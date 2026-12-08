import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { parseEnv } from "node:util";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import {
  EnvFileProvider,
  type EnvFileSettings,
  type ListedEnvFile,
} from "../src/env-file-provider.js";

let root: string;
let project: string;
let outside: string;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "pi-secret-env-"));
  project = join(root, "project");
  outside = join(root, "outside");
  await mkdir(project);
  await mkdir(outside);
});

afterEach(async () => {
  vi.unstubAllEnvs();
  await rm(root, { recursive: true, force: true });
});

async function put(path: string, text: string): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, text);
}

function provider(files: ListedEnvFile[] = [], gitIgnores?: () => Promise<boolean | undefined>) {
  const settings: EnvFileSettings = { files };
  return new EnvFileProvider({
    projectDirectory: () => project,
    settings: () => settings,
    gitIgnores: gitIgnores ?? (async () => undefined),
  });
}

describe("EnvFileProvider", () => {
  it("lists nested Env Files and their keys without values, skipping .git, node_modules, and .envrc", async () => {
    await put(join(project, ".env"), "ROOT_KEY=root-value-0001\n");
    await put(join(project, "packages/api/.env"), "DATABASE_URL=postgres://secret\n");
    await put(join(project, ".gitignore"), ".env*\n");
    await put(join(project, ".envrc"), "export NOT_AN_ENV_FILE=1\n");
    await put(join(project, "node_modules/dep/.env"), "DEP_KEY=dep\n");
    await put(join(project, ".git/.env"), "GIT_KEY=git\n");

    const env = provider();
    const files = await env.search({ limit: 20 });
    expect(files.entries.map((entry) => entry.kind === "item" && entry.title)).toEqual([
      ".env",
      join("packages", "api", ".env"),
    ]);
    expect(JSON.stringify(files)).not.toContain("root-value-0001");

    const path = join("packages", "api", ".env");
    const keys = await env.search({ item: path, limit: 20 });
    expect(keys.entries).toEqual([
      expect.objectContaining({ label: "DATABASE_URL", locator: `dotenv://${path}#DATABASE_URL` }),
    ]);
    expect(JSON.stringify(keys)).not.toContain("postgres://secret");
  });

  it("reads literal values without expansion and rejects missing keys, missing files, and bad locators", async () => {
    await put(join(project, ".env"), "PLAIN=${HOME}/x\n");
    const env = provider();

    expect(await env.read("dotenv://.env#PLAIN")).toBe("${HOME}/x");
    await expect(env.read("dotenv://.env#MISSING")).rejects.toThrow('.env has no key "MISSING"');
    await expect(env.read("dotenv://.env")).rejects.toThrow("is not an Env File locator");
    await rm(join(project, ".env"));
    await expect(env.read("dotenv://.env#PLAIN")).rejects.toThrow(".env does not exist");
  });

  it("enforces project path and settings-scope boundaries", async () => {
    await put(join(outside, ".env"), "OUT=outside-value\n");
    await put(join(project, "config/secrets.txt"), "IN=inside-value\n");
    await put(join(project, "node_modules/dep/.env"), "DEP=dep-value\n");

    for (const locator of [
      "dotenv://../outside/.env#OUT",
      `dotenv://${join(outside, ".env")}#OUT`,
      "dotenv://config/secrets.txt#IN",
      "dotenv://node_modules/dep/.env#DEP",
    ]) {
      await expect(provider().read(locator)).rejects.toThrow(
        "is not an Env File Pi Secret may use",
      );
    }

    // Project scope cannot authorize files outside the project; global scope can.
    const projectScoped = provider([{ path: join(outside, ".env"), scope: "project" }]);
    await expect(projectScoped.read(`dotenv://${join(outside, ".env")}#OUT`)).rejects.toThrow(
      "is not an Env File Pi Secret may use",
    );

    const listed = provider([
      { path: join(outside, ".env"), scope: "global" },
      { path: join(project, "config/secrets.txt"), scope: "project" },
    ]);
    expect(await listed.read("dotenv://../outside/.env#OUT")).toBe("outside-value");
    expect(await listed.read("dotenv://config/secrets.txt#IN")).toBe("inside-value");
  });

  it("resolves ~ and blocks symlinks escaping the project unless the real target is globally listed", async () => {
    vi.stubEnv("HOME", outside);
    await put(join(outside, "real.env"), "LINKED=linked-value\n");
    await symlink(join(outside, "real.env"), join(project, ".env"));
    await put(join(project, "inner.env"), "INNER=inner-value\n");
    await symlink(join(project, "inner.env"), join(project, ".env.inner"));

    await expect(provider().read("dotenv://.env#LINKED")).rejects.toThrow(
      "is not an Env File Pi Secret may use",
    );
    expect(await provider().read("dotenv://.env.inner#INNER")).toBe("inner-value");

    const listed = provider([{ path: "~/real.env", scope: "global" }]);
    expect(await listed.read("dotenv://~/real.env#LINKED")).toBe("linked-value");
    expect(await listed.read("dotenv://.env#LINKED")).toBe("linked-value");
    expect(await listed.describe("dotenv://.env#LINKED")).toMatchObject({
      vault: "outside project",
    });
  });

  it.each([
    ["single-quoted", "hash # inside"],
    ["double-quoted", "can't break\nline two"],
    ["backtick-quoted", "both ' and \" quotes"],
  ])(
    "saves %s values so parseEnv round-trips without altering existing lines",
    async (_branch, value) => {
      await put(join(project, ".env"), "EXISTING=keep # comment\nUNTERMINATED=yes");
      const env = provider();

      const locator = await env.save({ locator: "dotenv://.env#NEW_KEY", value });
      const text = await readFile(join(project, ".env"), "utf8");
      expect(text.startsWith("EXISTING=keep # comment\nUNTERMINATED=yes\n")).toBe(true);
      expect(parseEnv(text)).toEqual({ EXISTING: "keep", UNTERMINATED: "yes", NEW_KEY: value });
      expect(await env.read(locator)).toBe(value);
    },
  );

  it("creates new .env files with 0600 permissions and rejects unsafe or invalid saves", async () => {
    await put(join(project, ".env"), "TOKEN=old\n");
    await symlink(join(outside, "nowhere.env"), join(project, ".env.dangling"));
    const env = provider();

    await env.save({ locator: "dotenv://.env.local#CREATED", value: "plain-val" });
    const createdPath = join(project, ".env.local");
    expect(await readFile(createdPath, "utf8")).toBe("CREATED=plain-val\n");
    expect((await stat(createdPath)).mode & 0o777).toBe(0o600);

    await expect(env.save({ locator: "dotenv://.env#TOKEN", value: "new" })).rejects.toThrow(
      ".env already defines TOKEN",
    );
    await expect(
      env.save({ locator: "dotenv://.env#OTHER", value: "new", category: "Password" }),
    ).rejects.toThrow("Env Files have no item categories");
    await expect(env.save({ locator: "dotenv://.env#OTHER", value: "a'b\"c`d" })).rejects.toThrow(
      "cannot write this value",
    );
    await expect(env.save({ locator: "dotenv://.env#1BAD", value: "new" })).rejects.toThrow(
      "is not a key secret_save writes",
    );
    await expect(env.save({ locator: "dotenv://secrets.txt#TOKEN", value: "v" })).rejects.toThrow(
      "creates only files named .env or .env.*",
    );
    await expect(env.save({ locator: "dotenv://.env.dangling#TOKEN", value: "v" })).rejects.toThrow(
      "is a link to a file that does not exist",
    );
  });

  it("warns when a project Env File is not ignored by git", async () => {
    execFileSync("git", ["init", "--quiet"], { cwd: project, stdio: "ignore" });
    await put(join(project, ".gitignore"), ".env.local\n");
    await put(join(project, ".env"), "TOKEN=a\n");
    await put(join(project, ".env.local"), "TOKEN=b\n");
    const env = new EnvFileProvider({
      projectDirectory: () => project,
      settings: () => ({ files: [] }),
    });

    expect(await env.describe("dotenv://.env#TOKEN")).toMatchObject({
      warning: "not ignored by git",
    });
    expect(await env.describe("dotenv://.env.local#TOKEN")).not.toHaveProperty("warning");
  });
});
