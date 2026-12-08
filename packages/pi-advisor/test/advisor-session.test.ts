import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { onTestFinished, describe, expect, it } from "vite-plus/test";
import { Type } from "typebox";
import { InMemoryCredentialStore, InMemoryModelsStore, type Tool } from "@earendil-works/pi-ai";
import {
  createAgentSessionServices,
  DefaultResourceLoader,
  createAgentSessionFromServices,
  AgentSessionRuntime,
  ModelRuntime,
  SessionManager,
  SettingsManager,
  createCodemodeExtension,
  defineTool,
  type InlineExtension,
} from "@earendil-works/pi-coding-agent";
import { createAdvisorSession, disposeAdvisorSession } from "../src/advisor-session.js";
import { readAdvisorSettings } from "../src/advisor-settings.js";

const fixture = fileURLToPath(new URL("./fixtures/session-extension.ts", import.meta.url));
const adviceTool = defineTool({
  name: "advisor_report",
  label: "Advice",
  description: "Finish review",
  parameters: Type.Object({}),
  async execute() {
    return {
      content: [{ type: "text", text: "Done" }],
      details: {},
      terminate: true,
    };
  },
});

async function observedFixture(
  paths = [fixture],
  suppliedSettings?: SettingsManager,
  suppliedRuntime?: ModelRuntime,
  extensionFactories: InlineExtension[] = [],
) {
  const dir = await mkdtemp(join(tmpdir(), "advisor-sdk-"));
  onTestFinished(() => rm(dir, { recursive: true, force: true }));
  const settings =
    suppliedSettings ??
    SettingsManager.inMemory({
      compaction: { enabled: false },
      retry: { enabled: false },
    });
  const modelRuntime =
    suppliedRuntime ??
    (await ModelRuntime.create({
      credentials: new InMemoryCredentialStore(),
      modelsStore: new InMemoryModelsStore(),
      modelsPath: null,
      refreshOnCreate: false,
    }));
  const services = await createAgentSessionServices({
    cwd: dir,
    agentDir: dir,
    settingsManager: settings,
    modelRuntime,
    resourceLoaderOptions: {
      noExtensions: false,
      noSkills: true,
      noThemes: true,
      noContextFiles: true,
      noPromptTemplates: true,
      additionalExtensionPaths: paths,
      extensionFactories,
    },
  });
  const model = modelRuntime.getModel("advisor-fixture", "reviewer");
  if (!model) throw new Error("Fixture provider did not load");
  services.resourceLoader.getExtensions().runtime.flagValues.set("fixture-enabled", false);
  const created = await createAgentSessionFromServices({
    services,
    model,
    sessionManager: SessionManager.create(dir, join(dir, "sessions")),
  });
  const runtime = new AgentSessionRuntime(created.session, services, async () => {
    throw new Error("Fixture does not replace sessions");
  });
  await runtime.session.bindExtensions({ mode: "print" });
  onTestFinished(async () => {
    await runtime.session.abort();
    await runtime.dispose();
  });
  return { observed: runtime.session, dir };
}

function entry(session: AgentSessionRuntime["session"], customType: string) {
  return session.sessionManager
    .getBranch()
    .findLast((item) => item.type === "custom" && item.customType === customType);
}

describe("private Advisor native sessions", () => {
  it("omits the skills catalogue so skill changes keep the Advisor system prompt stable", async () => {
    const discoverFixture = fileURLToPath(
      new URL("./fixtures/skill-discover-extension.ts", import.meta.url),
    );
    const prompts: string[] = [];
    for (const skill of [undefined, "alpha", "beta"]) {
      const { observed, dir } = await observedFixture([fixture, discoverFixture]);
      if (skill) {
        for (const root of ["skills", "extension-skills"]) {
          await mkdir(join(dir, root, skill), { recursive: true });
          await writeFile(
            join(dir, root, skill, "SKILL.md"),
            `---\nname: ${skill}\ndescription: Observed ${skill} skill\n---\nBody\n`,
          );
        }
        const plain = new DefaultResourceLoader({
          cwd: dir,
          agentDir: dir,
          settingsManager: SettingsManager.inMemory(),
        });
        await plain.reload();
        expect(plain.getSkills().skills.map((item) => item.name)).toContain(skill);
      }
      const runtime = await createAdvisorSession(observed, {
        config: readAdvisorSettings(observed).settings,
        adviceTool,
      });
      onTestFinished(() => disposeAdvisorSession(runtime));
      expect(runtime.session.resourceLoader.getSkills().skills).toEqual([]);
      const created = runtime.session.systemPrompt.replaceAll(dir, "<dir>");
      await runtime.session.reload();
      expect(runtime.session.resourceLoader.getSkills().skills).toEqual([]);
      expect(runtime.session.systemPrompt.replaceAll(dir, "<dir>")).toBe(created);
      prompts.push(created);
    }
    expect(prompts[1]).toBe(prompts[0]);
    expect(prompts[2]).toBe(prompts[0]);
  });

  it("rejects opaque inline resources without replaying them", async () => {
    const name = "custom";
    let calls = 0;
    const { observed } = await observedFixture([fixture], undefined, undefined, [
      {
        name,
        hidden: true,
        factory(pi) {
          calls++;
          pi.registerCommand("custom-inline", { async handler() {} });
        },
      },
    ]);
    await expect(
      createAdvisorSession(observed, {
        config: readAdvisorSettings(observed).settings,
        adviceTool,
      }),
    ).rejects.toThrow(`recreation inputs (<inline:${name}>)`);
    expect(calls).toBe(1);
  });

  it("still rejects custom OAuth storage rather than copying its credentials", async () => {
    const credentials = new InMemoryCredentialStore();
    await credentials.modify("unused-offline-oauth", async () => ({
      type: "oauth",
      access: "offline-access",
      refresh: "offline-refresh",
      expires: 4102444800000,
    }));
    const models = await ModelRuntime.create({
      credentials,
      modelsStore: new InMemoryModelsStore(),
      modelsPath: null,
      refreshOnCreate: false,
    });
    const { observed } = await observedFixture([fixture], undefined, models);
    await expect(
      createAdvisorSession(observed, {
        config: readAdvisorSettings(observed).settings,
        adviceTool,
      }),
    ).rejects.toThrow("Unsupported Advisor custom OAuth storage");
  });

  it("reopens the actual native auth file rather than guessing or pinning a copied file credential", async () => {
    const authDir = await mkdtemp(join(tmpdir(), "advisor-auth-"));
    onTestFinished(() => rm(authDir, { recursive: true, force: true }));
    const authPath = join(authDir, "custom-auth.json");
    await writeFile(
      authPath,
      JSON.stringify({ "advisor-fixture": { type: "api_key", key: "first-file-key" } }),
    );
    const models = await ModelRuntime.create({
      authPath,
      modelsPath: null,
      refreshOnCreate: false,
    });
    const { observed } = await observedFixture([fixture], undefined, models);
    const runtime = await createAdvisorSession(observed, {
      config: readAdvisorSettings(observed).settings,
      adviceTool,
    });
    onTestFinished(() => disposeAdvisorSession(runtime));
    await writeFile(
      authPath,
      JSON.stringify({ "advisor-fixture": { type: "api_key", key: "rotated-native-file-key" } }),
    );
    expect((await runtime.session.modelRuntime.getAuth("advisor-fixture"))?.auth.apiKey).toBe(
      "rotated-native-file-key",
    );
    expect((await observed.modelRuntime.getAuth("advisor-fixture"))?.auth.apiKey).toBe(
      "rotated-native-file-key",
    );
  });

  it("keeps the advice tool active under built-in codemode only mode without widening the grant", async () => {
    const { observed } = await observedFixture(
      [fixture],
      SettingsManager.inMemory({ codemode: { mode: "only" }, compaction: { enabled: false } }),
      undefined,
      [{ name: "codemode", factory: createCodemodeExtension(), builtin: true }],
    );
    const config = readAdvisorSettings(observed).settings;
    const direct = await createAdvisorSession(observed, { config, adviceTool });
    onTestFinished(() => disposeAdvisorSession(direct));
    expect(direct.session.getActiveToolNames()).toEqual([...config.allowedTools, "advisor_report"]);
    const scripted = await createAdvisorSession(observed, {
      config: { ...config, allowedTools: [...config.allowedTools, "codemode"] },
      adviceTool,
    });
    onTestFinished(() => disposeAdvisorSession(scripted));
    expect(scripted.session.getActiveToolNames()).toEqual([
      ...config.allowedTools,
      "codemode",
      "advisor_report",
    ]);
    expect(scripted.session.getAllTools().map((tool) => tool.name)).not.toContain("bash");
    globalThis.advisorSessionDeactivatedTool = "advisor_report";
    try {
      await expect(createAdvisorSession(observed, { config, adviceTool })).rejects.toThrow(
        "Advisor advice tool is inactive after extension binding: advisor_report",
      );
    } finally {
      globalThis.advisorSessionDeactivatedTool = undefined;
    }
  });

  it("declares only granted direct and model-only tools while script-only grants stay callable", async () => {
    const exposures = fileURLToPath(new URL("./fixtures/exposure-extension.ts", import.meta.url));
    const { observed } = await observedFixture([fixture, exposures]);
    const settings = readAdvisorSettings(observed).settings;
    const config = {
      ...settings,
      allowedTools: [
        ...settings.allowedTools,
        "direct_tool",
        "codemode_tool",
        "deferred_tool",
        "model_only_tool",
      ],
    };
    const runtime = await createAdvisorSession(observed, { config, adviceTool });
    onTestFinished(() => disposeAdvisorSession(runtime));
    const declared = [
      "read",
      "grep",
      "find",
      "ls",
      "direct_tool",
      "model_only_tool",
      "advisor_report",
    ];
    expect(runtime.session.getActiveToolNames().toSorted()).toEqual(declared.toSorted());
    // The model request declares exactly those tools, in the same order across reload.
    const requests: Tool[][] = [];
    globalThis.advisorSessionRequestTools = requests;
    onTestFinished(() => {
      globalThis.advisorSessionRequestTools = undefined;
    });
    await runtime.session.prompt("First review");
    await runtime.session.reload();
    await runtime.session.prompt("Second review");
    expect(requests).toHaveLength(2);
    expect(requests[0]?.map((tool) => tool.name).toSorted()).toEqual(declared.toSorted());
    expect(requests[1]).toEqual(requests[0]);
    const declaredOrder = requests[0]?.map((tool) => tool.name) ?? [];
    expect(runtime.session.getCallableToolNames()).toEqual(
      expect.arrayContaining(["codemode_tool", "deferred_tool"]),
    );
    // An extension such as `tool_search` can still declare a granted script-only tool.
    runtime.session.setActiveToolsByName([
      ...runtime.session.getActiveToolNames(),
      "deferred_tool",
    ]);
    await runtime.session.prompt("Third review");
    expect(requests[2]?.map((tool) => tool.name)).toEqual([...declaredOrder, "deferred_tool"]);
    expect(requests[2]?.slice(0, declaredOrder.length)).toEqual(requests[0]);
  });

  it("requires Context Management grants for its private Notes, History, and Rollover", async () => {
    const contextManagement = fileURLToPath(
      new URL("../../pi-context-management/src/index.ts", import.meta.url),
    );
    const { observed } = await observedFixture([fixture, contextManagement]);
    const config = readAdvisorSettings(observed).settings;
    await expect(createAdvisorSession(observed, { config, adviceTool })).rejects.toThrow(
      /context_notes.*context_history.*context_rollover/,
    );
  });

  it("honors explicit model/thinking and runtime-only API keys without sharing provider state", async () => {
    const { observed } = await observedFixture();
    await observed.modelRuntime.setRuntimeApiKey("advisor-fixture", "runtime-only-key");
    const config = {
      ...readAdvisorSettings(observed).settings,
      model: "advisor-fixture/alternate",
      thinkingLevel: "high" as const,
    };
    const runtime = await createAdvisorSession(observed, { config, adviceTool });
    onTestFinished(() => disposeAdvisorSession(runtime));
    expect(runtime.session.model?.id).toBe("alternate");
    expect(runtime.session.thinkingLevel).toBe("high");
    expect((await runtime.session.modelRuntime.getAuth("advisor-fixture"))?.auth.apiKey).toBe(
      "runtime-only-key",
    );
    runtime.session.modelRuntime.unregisterProvider("advisor-fixture");
    expect(observed.modelRuntime.getModel("advisor-fixture", "reviewer")?.id).toBe("reviewer");
    await expect(
      createAdvisorSession(observed, {
        config: { ...config, model: "missing/provider" },
        adviceTool,
      }),
    ).rejects.toThrow(/model.*unavailable/i);
  });

  it("loads fresh session-bound factories with inherited provenance and false flags", async () => {
    const { observed } = await observedFixture(
      [],
      SettingsManager.inMemory({ extensions: [fixture], compaction: { enabled: false } }),
    );
    await observed.prompt("/touch-fixture");
    const before = structuredClone(observed.messages);
    const runtime = await createAdvisorSession(observed, {
      config: readAdvisorSettings(observed).settings,
      adviceTool,
    });
    onTestFinished(() => disposeAdvisorSession(runtime));
    await runtime.session.prompt("/touch-fixture");
    expect(entry(runtime.session, "fixture-touch")).toMatchObject({
      data: { touches: 1, flag: false, sessionId: runtime.session.sessionId },
    });
    expect(entry(observed, "fixture-touch")).toMatchObject({
      data: { touches: 1, sessionId: observed.sessionId },
    });
    expect(entry(runtime.session, "fixture-start")).toMatchObject({
      data: { privateRole: true },
    });
    expect(runtime.session.messages).toEqual([]);
    expect(observed.messages).toEqual(before);
    expect(runtime.session.modelRuntime).not.toBe(observed.modelRuntime);
  });
});
