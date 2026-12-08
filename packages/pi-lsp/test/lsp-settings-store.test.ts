import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { setImmediate as nextTurn } from "node:timers/promises";
import { SettingsManager } from "@earendil-works/pi-coding-agent";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { afterEach, expect, test } from "vite-plus/test";
import { writeLspEnablement } from "../src/lsp-settings-store.js";

const directories: string[] = [];

async function createSettingsDirectory(): Promise<string> {
  const directory = await mkdtemp(resolve(tmpdir(), "pi-lsp-store-"));
  directories.push(directory);
  return directory;
}

afterEach(async () => {
  await Promise.all(
    directories.splice(0).map((path) => rm(path, { force: true, recursive: true })),
  );
});

test("rejects untrusted project writes before creating project settings", async () => {
  const cwd = await createSettingsDirectory();
  await expect(
    writeLspEnablement({
      agentDirectory: cwd,
      cwd,
      projectTrusted: false,
      scope: "project",
      serverId: "typescript",
      enabled: false,
    }),
  ).rejects.toThrow("untrusted project");
  expect(await readdir(cwd)).toEqual([]);
});

test("serializes concurrent writes and coexists with native Pi SettingsManager locking", async () => {
  const cwd = await createSettingsDirectory();
  const path = resolve(cwd, "settings.json");
  await writeFile(path, JSON.stringify({ theme: "dark" }));
  const settings = SettingsManager.create(cwd, cwd, { projectTrusted: false });
  let finished = false;
  const writing = Promise.all(
    ["typescript", "__proto__"].map((serverId) =>
      writeLspEnablement({
        agentDirectory: cwd,
        cwd,
        projectTrusted: false,
        scope: "global",
        serverId,
        enabled: false,
      }),
    ),
  ).finally(() => {
    finished = true;
  });
  while (!finished && !existsSync(`${path}.lock`)) await nextTurn();

  settings.setTheme("light");
  await Promise.all([writing, settings.flush()]);

  expect(settings.drainErrors()).toEqual([]);
  expect(JSON.parse(await readFile(path, "utf8"))).toEqual({
    theme: "light",
    lsp: { enablement: { typescript: false, ["__proto__"]: false } },
  });
});

test("honors Pi's settings lock and leaves contended or invalid documents unchanged", async () => {
  const cwd = await createSettingsDirectory();
  const path = resolve(cwd, "settings.json");
  await writeFile(path, "{}");
  await mkdir(`${path}.lock`);
  await expect(
    writeLspEnablement({
      agentDirectory: cwd,
      cwd,
      projectTrusted: true,
      scope: "global",
      serverId: "typescript",
      enabled: false,
    }),
  ).rejects.toMatchObject({ code: "ELOCKED" });
  expect(await readFile(path, "utf8")).toBe("{}");

  await rm(`${path}.lock`, { recursive: true });
  await writeFile(path, '{"lsp":{"enablement":{"typescript":"false"}}}');
  await expect(
    writeLspEnablement({
      agentDirectory: cwd,
      cwd,
      projectTrusted: true,
      scope: "global",
      serverId: "typescript",
      enabled: false,
    }),
  ).rejects.toThrow();
  expect(await readFile(path, "utf8")).toBe('{"lsp":{"enablement":{"typescript":"false"}}}');
});
