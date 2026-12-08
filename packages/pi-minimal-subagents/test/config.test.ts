import { describe, expect, it } from "vite-plus/test";
import {
  resolveMinimalSubagentsConfig,
  resolveMinimalSubagentsSettings,
} from "../src/minimal-subagents-config.js";

const eligibleModels = ["provider/global", "provider/project"];

describe("minimal subagents configuration", () => {
  it("ignores untrusted project settings and their validation warnings", () => {
    const result = resolveMinimalSubagentsSettings(
      {
        getGlobalSettings: () => ({
          minimalSubagents: { enabled: false, baseToolset: ["context_*"], maxSubagentDepth: 3 },
        }),
        getProjectSettings: () => ({
          minimalSubagents: {
            enabled: true,
            maxSubagentDepth: 0,
            baseToolset: [],
            readToolset: ["lsp"],
            modifyToolset: false,
          },
        }),
        isProjectTrusted: () => false,
      },
      eligibleModels,
    );

    expect(result.subagentAccess).toMatchObject({ enabled: false, source: "global" });
    expect(result.maxSubagentDepth).toBe(3);
    expect(result.toolsets.baseToolset).toEqual(["context_*"]);
    expect(result.warnings).toEqual([]);
  });

  it("merges project overrides, deletes null-reset roles/depth, and replaces authored toolset arrays", () => {
    const result = resolveMinimalSubagentsConfig({
      globalSettings: {
        minimalSubagents: {
          enabled: false,
          maxSubagentDepth: 4,
          baseToolset: ["context_*"],
          readToolset: ["read", "lsp"],
          modifyToolset: ["bash", "dap"],
          modelRoles: {
            deleted: "provider/global",
            budget: { model: "provider/global:low", hint: "Global budget hint" },
            design: { model: "provider/global:low", hint: "Global hint" },
          },
        },
      },
      projectSettings: {
        minimalSubagents: {
          enabled: true,
          maxSubagentDepth: null,
          readToolset: [],
          modifyToolset: ["write", "edit"],
          modelRoles: {
            deleted: null,
            budget: "provider/project:high",
            design: { model: "provider/project:high" },
          },
        },
      },
      eligibleModelIds: eligibleModels,
    });

    expect(result.maxSubagentDepth).toBe(2);
    expect(result.subagentAccess).toMatchObject({ enabled: true, source: "project" });
    expect(result.toolsets).toEqual({
      baseToolset: ["context_*"],
      readToolset: [],
      modifyToolset: ["write", "edit"],
    });
    expect(result.modelRoles).toEqual([
      { name: "budget", model: "provider/project", thinkingLevel: "high" },
      { name: "design", model: "provider/project", thinkingLevel: "high", hint: "Global hint" },
    ]);
    expect(result.warnings).toEqual([]);
  });

  it("prefers exact eligible model IDs over thinking suffixes and keeps valid global settings on invalid project overrides", () => {
    const result = resolveMinimalSubagentsConfig({
      globalSettings: {
        minimalSubagents: {
          enabled: false,
          maxSubagentDepth: 3,
          modelRoles: {
            exactHigh: "provider/real:high",
            suffixed: "provider/base:high",
          },
        },
      },
      projectSettings: {
        minimalSubagents: {
          enabled: "yes",
          maxSubagentDepth: 0,
          readToolset: ["{read,grep}", "", "#comment"],
          modelRoles: {
            unknownSuffix: "provider/base:turbo",
            ineligible: "provider/missing:high",
          },
        },
      },
      eligibleModelIds: ["provider/base", "provider/real:high"],
    });

    expect(result.subagentAccess).toMatchObject({ enabled: false, source: "global" });
    expect(result.maxSubagentDepth).toBe(3);
    expect(result.toolsets.readToolset).toEqual(["{read,grep}"]);
    expect(result.modelRoles).toEqual([
      { name: "exactHigh", model: "provider/real:high" },
      { name: "suffixed", model: "provider/base", thinkingLevel: "high" },
    ]);
    expect(result.warnings.length).toBeGreaterThanOrEqual(5);
  });
});
