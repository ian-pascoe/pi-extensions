import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { SettingsManager } from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, test } from "vite-plus/test";
import { resolveDapSettings, type DapSettingsDocumentInput } from "../src/pi-dap-settings.js";

const temporaryDirectories: string[] = [];

type TestJsonObject = { readonly [key: string]: TestJsonValue };
type TestJsonValue = null | boolean | number | string | readonly TestJsonValue[] | TestJsonObject;

async function createSettingsReader(
  globalSettings: DapSettingsDocumentInput,
  projectSettings: DapSettingsDocumentInput,
  projectTrusted = true,
): Promise<SettingsManager> {
  const cwd = await mkdtemp(resolve(tmpdir(), "pi-dap-settings-project-"));
  const agentDirectory = await mkdtemp(resolve(tmpdir(), "pi-dap-settings-agent-"));
  temporaryDirectories.push(cwd, agentDirectory);
  await mkdir(resolve(cwd, ".pi"), { recursive: true });
  await writeFile(resolve(agentDirectory, "settings.json"), JSON.stringify(globalSettings));
  await writeFile(resolve(cwd, ".pi/settings.json"), JSON.stringify(projectSettings));
  return SettingsManager.create(cwd, agentDirectory, { projectTrusted });
}

const stdioAdapter = (command: string) => ({ command, transport: "stdio" });
const tcpAdapter = (command: string) => ({ command, transport: { type: "tcp" } });
const launchProfile = (adapter: string, argumentsValue: TestJsonObject = {}) => ({
  adapter,
  arguments: argumentsValue,
});

afterEach(async () => {
  await Promise.all(
    temporaryDirectories
      .splice(0)
      .map((directory) => rm(directory, { force: true, recursive: true })),
  );
});

describe("resolveDapSettings", () => {
  test("excludes untrusted project settings, and replaces or removes trusted entries", async () => {
    const untrusted = resolveDapSettings(
      await createSettingsReader(
        {
          dap: {
            adapters: { global: stdioAdapter("global-adapter") },
            profiles: { global: launchProfile("global") },
          },
        },
        {
          dap: {
            adapters: { project: stdioAdapter("project-adapter") },
            profiles: { project: launchProfile("project") },
          },
        },
        false,
      ),
    );
    expect([...untrusted.adapters.keys()]).toEqual(["global"]);
    expect([...untrusted.profiles.keys()]).toEqual(["global"]);

    const trusted = resolveDapSettings(
      await createSettingsReader(
        {
          dap: {
            adapters: {
              deleted: stdioAdapter("delete-me"),
              replaced: { ...stdioAdapter("global-adapter"), args: ["global"] },
            },
            profiles: {
              deleted: launchProfile("deleted"),
              replaced: launchProfile("replaced", { global: true }),
            },
          },
        },
        {
          dap: {
            adapters: { deleted: null, replaced: tcpAdapter("project-adapter") },
            profiles: { deleted: null, replaced: launchProfile("replaced", { project: true }) },
          },
        },
      ),
    );
    expect([...trusted.adapters.keys()]).toEqual(["replaced"]);
    expect(trusted.adapters.get("replaced")).toMatchObject({
      args: [],
      command: "project-adapter",
      transport: { host: "127.0.0.1", port: 0, type: "tcp" },
    });
    expect(trusted.profiles.get("replaced")).toEqual({
      adapterId: "replaced",
      arguments: { project: true },
      id: "replaced",
    });
  });

  test("quarantines invalid replacements, stdio $PORT, and dangling profile adapters without global fallback", async () => {
    const settings = resolveDapSettings(
      await createSettingsReader(
        {
          dap: {
            adapters: {
              node: stdioAdapter("global-node"),
              stdioPort: { ...stdioAdapter("adapter"), args: ["--listen=$PORT"] },
              removed: stdioAdapter("removed"),
              valid: stdioAdapter("valid"),
            },
            profiles: {
              node: launchProfile("node"),
              dangling: launchProfile("removed"),
              valid: launchProfile("valid"),
            },
          },
        },
        {
          dap: {
            adapters: {
              node: { ...stdioAdapter("project-node"), unexpected: true },
              removed: null,
            },
            profiles: {
              node: { ...launchProfile("valid"), unexpected: true },
            },
          },
        },
      ),
    );

    expect([...settings.adapters.keys()]).toEqual(["valid"]);
    expect([...settings.profiles.keys()]).toEqual(["valid"]);
    expect(settings.warnings).toEqual([
      expect.stringContaining("dap.adapters.stdioPort.args"),
      expect.stringContaining("project dap.adapters.node.unexpected"),
      expect.stringContaining("project dap.profiles.node.unexpected"),
      expect.stringContaining("dap.profiles.dangling.adapter"),
    ]);
  });
});
