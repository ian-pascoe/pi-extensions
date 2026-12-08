import { mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vite-plus/test";
import {
  type MinimalSubagentsSettingsScope,
  writeMinimalSubagentsEnabled,
} from "../src/minimal-subagents-settings-writer.js";

const temporaryDirectories: string[] = [];

async function createWriterHarness(projectTrusted = true) {
  const root = await mkdtemp(join(tmpdir(), "minimal-subagents-settings-"));
  temporaryDirectories.push(root);
  const agentDirectory = join(root, "agent");
  const cwd = join(root, "project");
  const context = {
    cwd,
    isProjectTrusted: () => projectTrusted,
  };
  return {
    agentDirectory,
    cwd,
    globalPath: join(agentDirectory, "settings.json"),
    projectPath: join(cwd, ".pi", "settings.json"),
    write: (scope: MinimalSubagentsSettingsScope, enabled: boolean | undefined) =>
      writeMinimalSubagentsEnabled(context, agentDirectory, scope, enabled),
  };
}

afterEach(async () => {
  await Promise.all(
    temporaryDirectories.splice(0).map((directory) => rm(directory, { recursive: true })),
  );
});

describe("minimal subagents settings writer", () => {
  it("writes private settings, preserves sibling keys and mode, and prunes an empty section on reset", async () => {
    const harness = await createWriterHarness();

    await harness.write("project", false);
    expect((await stat(harness.projectPath)).mode & 0o777).toBe(0o600);
    expect(JSON.parse(await readFile(harness.projectPath, "utf8"))).toEqual({
      minimalSubagents: { enabled: false },
    });

    await mkdir(harness.agentDirectory, { recursive: true });
    await writeFile(
      harness.globalPath,
      JSON.stringify({ theme: "dark", minimalSubagents: { enabled: false, maxSubagentDepth: 3 } }),
      { mode: 0o640 },
    );

    await harness.write("global", true);
    expect(JSON.parse(await readFile(harness.globalPath, "utf8"))).toEqual({
      theme: "dark",
      minimalSubagents: { enabled: true, maxSubagentDepth: 3 },
    });
    expect((await stat(harness.globalPath)).mode & 0o777).toBe(0o640);

    await harness.write("global", undefined);
    expect(JSON.parse(await readFile(harness.globalPath, "utf8"))).toEqual({
      theme: "dark",
      minimalSubagents: { maxSubagentDepth: 3 },
    });

    await harness.write("project", undefined);
    expect(JSON.parse(await readFile(harness.projectPath, "utf8"))).toEqual({});
  });

  it("rejects malformed settings without changing the original file or leaving temp files", async () => {
    const harness = await createWriterHarness();
    await mkdir(harness.agentDirectory, { recursive: true });
    await writeFile(harness.globalPath, "{ broken");

    await expect(harness.write("global", true)).rejects.toThrow(/malformed/);
    await expect(readFile(harness.globalPath, "utf8")).resolves.toBe("{ broken");
    expect((await readdir(harness.agentDirectory)).filter((name) => name.endsWith(".tmp"))).toEqual(
      [],
    );
  });

  it("refuses an untrusted project before creating its settings directory", async () => {
    const harness = await createWriterHarness(false);

    await expect(harness.write("project", true)).rejects.toThrow(/project is not trusted/);
    await expect(stat(join(harness.cwd, ".pi"))).rejects.toMatchObject({ code: "ENOENT" });
  });
});
