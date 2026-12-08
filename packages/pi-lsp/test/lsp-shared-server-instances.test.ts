import { mkdir, readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { Type } from "typebox";
import { Value } from "typebox/value";
import { afterEach, describe, expect, test } from "vite-plus/test";
import {
  createExtensionHarness,
  type ExtensionHarness,
  type ExtensionHarnessDirectories,
  makeTemporaryDirectory,
  removeHarnessDirectories,
  resetSharedServerInstancePool,
  shutdownExtension,
  startExtension,
} from "./extension-harness.js";
import { toToolContext } from "./tool-context.js";

const fakeServerPath = fileURLToPath(new URL("fixtures/fake-lsp-server.mjs", import.meta.url));

interface SharedProject {
  readonly directories: ExtensionHarnessDirectories;
  readonly filePath: string;
  launches(): Promise<number[]>;
}

async function createSharedProject(
  environment: Readonly<Record<string, string>> = {},
): Promise<SharedProject> {
  const cwd = await makeTemporaryDirectory("pi-lsp-shared-cwd-");
  const agentDirectory = await makeTemporaryDirectory("pi-lsp-shared-agent-");
  const launchLog = resolve(agentDirectory, "launches.log");
  await writeFile(
    resolve(agentDirectory, "settings.json"),
    JSON.stringify({
      lsp: {
        timeouts: { diagnosticsMs: 2_000, initializeMs: 5_000, shutdownMs: 1_000 },
        servers: {
          fake: {
            command: process.execPath,
            args: [fakeServerPath],
            environment: { FAKE_LAUNCH_LOG: launchLog, ...environment },
            languages: [{ extensions: [".ts"], languageId: "typescript" }],
          },
        },
      },
    }),
  );
  const filePath = resolve(cwd, "source.ts");
  await writeFile(filePath, "const value = 1;\n");
  return {
    directories: { cwd, agentDirectory },
    filePath,
    launches: async () =>
      (await readFile(launchLog, "utf8").catch(() => ""))
        .split("\n")
        .filter((line) => line !== "")
        .map(Number),
  };
}

const openSessions: ExtensionHarness[] = [];

async function openSession(project: SharedProject, projectTrusted = false) {
  const harness = await createExtensionHarness(projectTrusted, {}, false, project.directories);
  openSessions.push(harness);
  await startExtension(harness);
  return harness;
}

async function runTool(
  harness: ExtensionHarness,
  name: string,
  parameters: Readonly<Record<string, string | number>>,
) {
  const tool = harness.runner.getToolDefinition(name);
  if (tool === undefined) throw new Error(`Expected ${name}`);
  return tool.execute(
    name,
    parameters,
    undefined,
    undefined,
    toToolContext(harness.runner.createContext()),
  );
}

const StatusServersSchema = Type.Object(
  {
    servers: Type.Array(
      Type.Object(
        {
          state: Type.String(),
          shared_with_sessions: Type.Optional(Type.Integer()),
        },
        { additionalProperties: true },
      ),
    ),
  },
  { additionalProperties: true },
);

async function statusServer(harness: ExtensionHarness) {
  const result = await runTool(harness, "lsp_status", {});
  return Value.Parse(StatusServersSchema, result.structuredContent).servers[0];
}

function isRunning(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function openLeasingSessions(project: SharedProject) {
  const parent = await openSession(project);
  const child = await openSession(project);
  const start = { server_id: "fake", file_path: project.filePath };
  await runTool(parent, "lsp_capabilities", start);
  await runTool(child, "lsp_capabilities", start);
  const launches = await project.launches();
  const [pid] = launches;
  if (pid === undefined) throw new Error("Expected a launch");
  return { parent, child, start, launches, pid };
}

afterEach(async () => {
  await Promise.all(openSessions.splice(0).map((harness) => shutdownExtension(harness)));
  const leftOver = resetSharedServerInstancePool();
  await removeHarnessDirectories();
  expect(leftOver).toBe(0);
});

describe("Server Instances shared across sessions in one Pi process", () => {
  test("shares one process across identical sessions and stops it only when the last leaseholder shuts down", async () => {
    const project = await createSharedProject();
    const { parent, child, launches, pid } = await openLeasingSessions(project);
    const bystander = await openSession(project);

    expect(launches).toHaveLength(1);
    expect((await statusServer(parent))?.shared_with_sessions).toBe(1);

    await shutdownExtension(child);
    expect(isRunning(pid)).toBe(true);
    expect((await statusServer(parent))?.shared_with_sessions).toBeUndefined();

    await shutdownExtension(parent);
    expect(isRunning(pid)).toBe(false);
    expect(await statusServer(bystander)).toBeUndefined();
  });

  test("isolates a session that sees a trusted project override into its own process", async () => {
    const project = await createSharedProject();
    const { cwd, agentDirectory } = project.directories;
    const globalSettings = JSON.parse(
      await readFile(resolve(agentDirectory, "settings.json"), "utf8"),
    );
    await mkdir(resolve(cwd, ".pi"));
    await writeFile(
      resolve(cwd, ".pi/settings.json"),
      JSON.stringify({
        lsp: {
          servers: {
            fake: { ...globalSettings.lsp.servers.fake, settings: { project: true } },
          },
        },
      }),
    );
    const trusting = await openSession(project, true);
    const untrusting = await openSession(project, false);
    const start = { server_id: "fake", file_path: project.filePath };

    await runTool(trusting, "lsp_capabilities", start);
    await runTool(untrusting, "lsp_capabilities", start);

    expect(await project.launches()).toHaveLength(2);
  });

  test("a crash makes the instance unavailable in both sessions, and lsp_restart from either recovers both", async () => {
    const project = await createSharedProject();
    const { parent, child, start, pid } = await openLeasingSessions(project);

    process.kill(pid, "SIGKILL");

    await expect.poll(async () => (await statusServer(parent))?.state).toBe("unavailable");
    expect((await statusServer(child))?.state).toBe("unavailable");
    await expect(runTool(parent, "lsp_capabilities", start)).rejects.toThrow("unavailable");
    await runTool(child, "lsp_restart", start);
    await runTool(parent, "lsp_capabilities", start);
    expect(await project.launches()).toHaveLength(2);
    expect((await statusServer(parent))?.state).toBe("running");
  });

  test("a server-initiated edit becomes a preview only in a sole leaseholder's session", async () => {
    const replyLog = resolve(await makeTemporaryDirectory("pi-lsp-shared-edits-"), "replies.log");
    const project = await createSharedProject({
      FAKE_APPLY_EDIT_ON_HOVER: "1",
      FAKE_APPLY_EDIT_LOG: replyLog,
    });
    const parent = await openSession(project);
    const child = await openSession(project);
    const hover = { file_path: project.filePath, line: 1, character: 1 };

    const sole = await runTool(parent, "lsp_hover", hover);
    const [previewId] = Value.Parse(
      Type.Object({ server_preview_ids: Type.Array(Type.String()) }),
      sole.structuredContent,
    ).server_preview_ids;
    expect(previewId).toBeDefined();

    const shared = await runTool(child, "lsp_hover", hover);
    expect(shared.structuredContent).not.toHaveProperty("server_preview_ids");
    const replies = (await readFile(replyLog, "utf8"))
      .split("\n")
      .filter((line) => line !== "")
      .map((line) => JSON.parse(line));
    expect(replies).toEqual([
      {
        applied: false,
        failureReason: `Pi LSP: workspace edit captured as preview ${previewId}`,
      },
      {
        applied: false,
        failureReason:
          "Pi LSP: workspace edit preview rejected: the shared Server Instance cannot attribute the edit to a session",
      },
    ]);
  });
});
