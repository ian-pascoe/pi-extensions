import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createAssistantMessageEventStream,
  fauxAssistantMessage,
  fauxToolCall,
  InMemoryCredentialStore,
  InMemoryModelsStore,
  type AssistantMessage,
} from "@earendil-works/pi-ai";
import { getModel } from "@earendil-works/pi-ai/compat";
import {
  createAgentSession,
  createCodemodeExtension,
  DefaultResourceLoader,
  defineTool,
  ModelRuntime,
  SessionManager,
  SettingsManager,
  type AgentSession,
  type ExtensionFactory,
} from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { afterEach, describe, expect, test } from "vite-plus/test";
import {
  expectToolOutputMatches,
  recordToolOutputs,
  type ToolOutputDeclaration,
} from "../src/tool-testing.js";

const Output = Type.Object({ count: Type.Integer(), label: Type.String() });

test("expectToolOutputMatches accepts conforming and error results and lists every violation", () => {
  const typed = { name: "typed", outputSchema: Output };
  expect(() =>
    expectToolOutputMatches(typed, { structuredContent: { count: 1, label: "a" } }),
  ).not.toThrow();
  expect(() => expectToolOutputMatches(typed, { isError: true })).not.toThrow();
  expect(() => expectToolOutputMatches(typed, { structuredContent: { count: "x" } })).toThrow(
    /^typed:\n {2}structuredContent \/.*label.*\n {2}structuredContent \/count /s,
  );
});

const directories: string[] = [];
const sessions: AgentSession[] = [];

afterEach(async () => {
  for (const session of sessions.splice(0)) session.dispose();
  await Promise.all(
    directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })),
  );
});

const retired = new Set<string>();
const text = (value: string) => [{ type: "text" as const, text: value }];

const tools = [
  defineTool({
    name: "good",
    label: "Good",
    description: "Conforming.",
    parameters: Type.Object({}),
    outputSchema: Output,
    async execute() {
      return {
        content: text("ok"),
        details: undefined,
        structuredContent: { count: 1, label: "good" },
      };
    },
  }),
  defineTool({
    name: "undeclared",
    label: "Undeclared",
    description: "Sets structuredContent without an outputSchema.",
    parameters: Type.Object({}),
    async execute() {
      return { content: text("ok"), details: undefined, structuredContent: { count: 1 } };
    },
  }),
  defineTool({
    name: "forgetful",
    label: "Forgetful",
    description: "Declares an outputSchema but sets no structuredContent.",
    parameters: Type.Object({}),
    outputSchema: Output,
    async execute() {
      return { content: text("ok"), details: undefined };
    },
  }),
  defineTool({
    name: "wrong",
    label: "Wrong",
    description: "Violates its outputSchema.",
    parameters: Type.Object({}),
    outputSchema: Output,
    async execute() {
      return { content: text("ok"), details: undefined, structuredContent: { count: "x" } };
    },
  }),
  defineTool({
    name: "retire",
    label: "Retire",
    description: "Removes `good` from the tool set the recorder looks up.",
    parameters: Type.Object({}),
    async execute() {
      retired.add("good");
      return { content: text("ok"), details: undefined };
    },
  }),
  defineTool({
    name: "failing",
    label: "Failing",
    description: "Throws, so its error result has no structuredContent.",
    parameters: Type.Object({}),
    outputSchema: Output,
    async execute() {
      throw new Error("boom");
    },
  }),
];

const breakingRedactor: ExtensionFactory = (pi) => {
  pi.on("tool_result", (event) =>
    event.toolName === "good" ? { structuredContent: { count: "redacted", label: "good" } } : {},
  );
};

async function session(before: ExtensionFactory[], turns: readonly AssistantMessage[]) {
  retired.clear();
  let running: AgentSession | undefined;
  const lookup = (name: string): ToolOutputDeclaration | undefined =>
    retired.has(name) ? undefined : running?.getToolDefinition(name);
  const recorder = recordToolOutputs(lookup);
  const cwd = await mkdtemp(join(tmpdir(), "pi-utils-tool-output-"));
  directories.push(cwd);
  const agentDir = join(cwd, "agent");
  await mkdir(agentDir);
  const model = getModel("deepseek", "deepseek-flash");
  if (model === undefined) throw new Error("Missing pinned DeepSeek model");
  const settings = SettingsManager.inMemory({
    retry: { enabled: false },
    codemode: { mode: "on" },
    defaultTools: ["codemode", ...tools.map(({ name }) => name)],
  });
  const loader = new DefaultResourceLoader({
    cwd,
    agentDir,
    settingsManager: settings,
    noExtensions: false,
    noSkills: true,
    noPromptTemplates: true,
    noThemes: true,
    noContextFiles: true,
    extensionFactories: [
      { name: "codemode", factory: createCodemodeExtension(), builtin: true, replaceable: true },
      (pi) => {
        for (const tool of tools) pi.registerTool(tool);
      },
      (pi) =>
        pi.registerProvider("deepseek", {
          api: "openai-completions",
          models: [model],
          streamSimple() {
            throw new Error("Unexpected direct provider request");
          },
        }),
      ...before,
      recorder.extension,
    ],
    systemPromptOverride: () => "Standing instructions.",
  });
  await loader.reload();
  expect(loader.getExtensions().errors).toEqual([]);
  const modelRuntime = await ModelRuntime.create({
    credentials: new InMemoryCredentialStore(),
    modelsStore: new InMemoryModelsStore(),
    modelsPath: join(cwd, "models.json"),
    allowModelNetwork: false,
  });
  await modelRuntime.setRuntimeApiKey("deepseek", "TEST-NOT-A-REAL-KEY");
  const { session } = await createAgentSession({
    cwd,
    agentDir,
    model,
    modelRuntime,
    resourceLoader: loader,
    sessionManager: SessionManager.create(cwd, cwd),
    settingsManager: settings,
  });
  sessions.push(session);
  running = session;
  const responses = [...turns, fauxAssistantMessage("Done.")];
  session.agent.streamFunction = (currentModel) => {
    const next = responses.shift();
    if (next === undefined) throw new Error("Unexpected model request");
    const message: AssistantMessage = {
      ...next,
      api: currentModel.api,
      provider: currentModel.provider,
      model: currentModel.id,
    };
    const stream = createAssistantMessageEventStream();
    queueMicrotask(() =>
      stream.push({
        type: "done",
        reason: message.stopReason === "toolUse" ? "toolUse" : "stop",
        message,
      }),
    );
    return stream;
  };
  await session.bindExtensions({ mode: "rpc" });
  await session.prompt("Go");
  return { recorder, lookup };
}

const script = (...names: string[]) =>
  fauxAssistantMessage(
    fauxToolCall("codemode", {
      code: names.map((name) => `try { await tools.${name}({}); } catch {}`).join("\n"),
    }),
    { stopReason: "toolUse" },
  );

describe("recordToolOutputs", () => {
  test("passes conforming nested codemode and error calls and snapshots declarations at fire time", async () => {
    const { recorder, lookup } = await session([], [script("good", "failing", "retire")]);
    expect(lookup("good")).toBeUndefined();
    const nested = recorder.outputs.find(({ toolName }) => toolName === "good");
    expect(nested?.toolCallId).toContain("/");
    expect(nested?.declaration?.outputSchema).toBe(Output);
    expect(() => recorder.check()).not.toThrow();
  });

  test("reports every violation together, naming each tool and call", async () => {
    const { recorder } = await session([], [script("good", "undeclared", "forgetful", "wrong")]);
    let message = "";
    try {
      recorder.check();
    } catch (error) {
      message = error instanceof Error ? error.message : String(error);
    }
    expect(message).toMatch(/^4 tool output violation\(s\):/);
    expect(message).toMatch(/undeclared \(call [^)]*\): .*no outputSchema/);
    expect(message).toMatch(/forgetful \(call [^)]*\): .*no structuredContent/);
    expect(message.match(/wrong \(call [^)]*\): structuredContent \//g)).toHaveLength(2);
    expect(message).not.toMatch(/good \(/);
  });

  test("loaded last, sees structuredContent modified by an earlier tool_result handler", async () => {
    const { recorder } = await session([breakingRedactor], [script("good")]);
    expect(() => recorder.check()).toThrow(/good \(call [^)]*\): structuredContent \/count /);
  });
});
