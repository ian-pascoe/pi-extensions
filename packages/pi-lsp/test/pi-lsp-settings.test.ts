import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { SettingsManager } from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, test } from "vite-plus/test";
import { resolveLspSettings } from "../src/pi-lsp-settings.js";
import type { LspSettingsDocumentInput } from "../src/pi-lsp-settings.js";

const temporaryDirectories: string[] = [];

async function createSettingsReader(
  globalSettings: LspSettingsDocumentInput,
  projectSettings: LspSettingsDocumentInput,
  projectTrusted: boolean,
): Promise<SettingsManager> {
  const cwd = await mkdtemp(resolve(tmpdir(), "pi-lsp-settings-project-"));
  const agentDirectory = await mkdtemp(resolve(tmpdir(), "pi-lsp-settings-agent-"));
  temporaryDirectories.push(cwd, agentDirectory);
  await mkdir(resolve(cwd, ".pi"), { recursive: true });
  await writeFile(resolve(agentDirectory, "settings.json"), JSON.stringify(globalSettings));
  await writeFile(resolve(cwd, ".pi/settings.json"), JSON.stringify(projectSettings));
  return SettingsManager.create(cwd, agentDirectory, { projectTrusted });
}

function typescriptServer(command: string) {
  return {
    command,
    languages: [{ extensions: [".ts"], languageId: "typescript" }],
  };
}

afterEach(async () => {
  await Promise.all(
    temporaryDirectories
      .splice(0)
      .map((directory) => rm(directory, { force: true, recursive: true })),
  );
});

describe("resolveLspSettings", () => {
  test("excludes project settings through an untrusted SettingsManager", async () => {
    const reader = await createSettingsReader(
      {
        lsp: { servers: { global: typescriptServer("global-lsp") }, enablement: { global: false } },
      },
      {
        lsp: {
          servers: { project: typescriptServer("project-lsp") },
          enablement: { global: true },
        },
      },
      false,
    );

    const settings = resolveLspSettings(reader);
    expect([...settings.servers.keys()]).toEqual(["global"]);
    expect(settings.enablement.get("global")).toEqual({ enabled: false, scope: "global" });
  });

  test("merges global and project enablement, server replacement, null removal, and environment null-deletion", async () => {
    process.env.PI_LSP_SETTINGS_INHERITED = "inherited";
    try {
      const reader = await createSettingsReader(
        {
          lsp: {
            servers: {
              deleted: typescriptServer("delete-me"),
              replaced: { ...typescriptServer("global-lsp"), args: ["global"] },
            },
            enablement: { replaced: false, globalOnly: false },
          },
        },
        {
          lsp: {
            servers: {
              deleted: null,
              replaced: {
                ...typescriptServer("project-lsp"),
                environment: {
                  PI_LSP_SETTINGS_ADDED: "added",
                  PI_LSP_SETTINGS_INHERITED: null,
                },
              },
            },
            enablement: { replaced: true },
          },
        },
        true,
      );

      const settings = resolveLspSettings(reader);
      expect([...settings.servers.keys()]).toEqual(["replaced"]);
      expect(settings.servers.get("replaced")).toMatchObject({
        args: [],
        command: "project-lsp",
      });
      expect(settings.servers.get("replaced")?.environment.PI_LSP_SETTINGS_ADDED).toBe("added");
      expect(
        settings.servers.get("replaced")?.environment.PI_LSP_SETTINGS_INHERITED,
      ).toBeUndefined();
      expect([...settings.enablement]).toEqual([
        ["replaced", { enabled: true, scope: "project" }],
        ["globalOnly", { enabled: false, scope: "global" }],
      ]);
      expect(settings.warnings).toEqual([]);
    } finally {
      delete process.env.PI_LSP_SETTINGS_INHERITED;
    }
  });

  test("quarantines an invalid project replacement instead of falling back to its global server", async () => {
    const reader = await createSettingsReader(
      { lsp: { servers: { typescript: typescriptServer("global-lsp") } } },
      {
        lsp: {
          servers: {
            typescript: { ...typescriptServer("project-lsp"), unknownServerField: true },
            javascript: typescriptServer("project-valid-lsp"),
          },
        },
      },
      true,
    );

    const settings = resolveLspSettings(reader);
    expect([...settings.servers.keys()]).toEqual(["javascript"]);
    expect(settings.warnings).toEqual([
      expect.stringContaining("project lsp.servers.typescript.unknownServerField"),
    ]);
  });

  test("quarantines impossible root marker gates and invalid workspaceRootMarkers", async () => {
    const reader = await createSettingsReader(
      {
        lsp: {
          servers: {
            gated: {
              ...typescriptServer("gated-lsp"),
              requireRootMarker: true,
              rootMarkers: ["tsconfig.json"],
              workspaceRootMarkers: ["pnpm-workspace.yaml"],
            },
            impossible: {
              ...typescriptServer("impossible-lsp"),
              requireRootMarker: true,
              rootMarkers: [],
            },
            blankWorkspace: {
              ...typescriptServer("blank-lsp"),
              workspaceRootMarkers: [""],
            },
          },
        },
      },
      {},
      true,
    );

    const settings = resolveLspSettings(reader);
    expect([...settings.servers.keys()]).toEqual(["gated"]);
    expect(settings.servers.get("gated")).toMatchObject({
      requireRootMarker: true,
      workspaceRootMarkers: ["pnpm-workspace.yaml"],
    });
    expect(settings.warnings).toHaveLength(2);
  });
});
