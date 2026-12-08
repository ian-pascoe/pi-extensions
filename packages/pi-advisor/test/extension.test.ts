import { onTestFinished, expect, it, vi } from "vite-plus/test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  InMemoryCredentialStore,
  InMemoryModelsStore,
  createAssistantMessageEventStream,
  fauxAssistantMessage,
  getCurrentSystemPrompt,
  getCurrentTools,
  toToolDeclaration,
  type Context,
  type SystemMessage,
} from "@earendil-works/pi-ai";
import {
  AgentSessionRuntime,
  createAgentSessionServices,
  createCodemodeExtension,
  createAgentSessionFromServices,
  ModelRuntime,
  SessionManager,
  SettingsManager,
} from "@earendil-works/pi-coding-agent";
import "./fixtures/observer-extension.js";

/**
 * Pi 1.1 stamps each assistant message with the wall-clock `durationMs` of its call. Two runtimes
 * differ by a few milliseconds under load, so every transcript compared here zeroes it.
 */
const withStableDuration = <Message extends object>(message: Message): Message =>
  "durationMs" in message ? { ...message, durationMs: 0 } : message;

/** Pi 0.86+ records tool declarations on system messages; compare declarations, not callbacks. */
function sessionTranscript(runtime: AgentSessionRuntime | undefined) {
  return runtime?.session.messages.map((message) => {
    if (message.role === "system" && message.toolsAdded) {
      return {
        ...message,
        toolsAdded: message.toolsAdded.map((tool) => {
          const { name, description, parameters } = toToolDeclaration(tool);
          return { name, description, parameters };
        }),
      };
    }
    return withStableDuration(message);
  });
}

const isSystem = (message: { role: string }): message is SystemMessage => message.role === "system";
const conversation = <T extends { role: string }>(messages: T[] = []) =>
  messages.filter((message) => !isSystem(message));

/** Current prompt, ordered tools, and conversation after replaying Pi's system deltas. */
function sessionState(runtime: AgentSessionRuntime | undefined) {
  const transcript = sessionTranscript(runtime) ?? [];
  const system = transcript.filter(isSystem);
  return {
    systemPrompt: getCurrentSystemPrompt(system),
    tools: getCurrentTools(system),
    messages: conversation(transcript),
  };
}

it.each(["none", "only"] as const)(
  "preserves exact main inputs and tool deltas (built-in codemode: %s)",
  async (codemodeMode) => {
    const combined = codemodeMode !== "none";
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-09-12T12:00:00Z"));
    onTestFinished(() => {
      vi.useRealTimers();
    });
    const directory = await mkdtemp(join(tmpdir(), "advisor-extension-"));
    onTestFinished(() => rm(directory, { recursive: true, force: true }));
    vi.stubEnv("PI_CODING_AGENT_DIR", directory);
    onTestFinished(() => {
      vi.unstubAllEnvs();
    });
    const runtimes: AgentSessionRuntime[] = [];
    onTestFinished(async () => {
      for (const runtime of runtimes) {
        await runtime.session.abort();
        await runtime.dispose();
      }
    });
    const mainRequests: Context[] = [];
    const reviewRequests: Context[] = [];
    globalThis.advisorObserverTest = {
      stream(model, context) {
        const privateRole = context.tools?.some((tool) => tool.name === "advisor_report");
        (privateRole ? reviewRequests : mainRequests).push(
          structuredClone({
            ...context,
            messages: context.messages.map(withStableDuration),
            tools: (context.tools ?? []).map(({ name, description, parameters }) => ({
              name,
              description,
              parameters,
            })),
          }),
        );
        const message = {
          ...fauxAssistantMessage("Done"),
          api: model.api,
          provider: model.provider,
          model: model.id,
        };
        if (privateRole) {
          message.content = [
            {
              type: "toolCall",
              id: "report",
              name: "advisor_report",
              arguments: { severity: "none" },
            },
          ];
          message.stopReason = "toolUse";
        }
        const stream = createAssistantMessageEventStream();
        queueMicrotask(() =>
          stream.push({ type: "done", reason: privateRole ? "toolUse" : "stop", message }),
        );
        return stream;
      },
    };
    for (const enabled of [false, true]) {
      const modelRuntime = await ModelRuntime.create({
        credentials: new InMemoryCredentialStore(),
        modelsStore: new InMemoryModelsStore(),
        modelsPath: null,
        refreshOnCreate: false,
      });
      const document = {
        advisor: {
          enabled,
          catchUpThreshold: "off",
          allowedTools: [
            "read",
            "grep",
            "find",
            "ls",
            ...(combined ? ["context_notes", "context_history", "context_rollover"] : []),
          ],
        },
        defaultTools: [combined ? "+codemode" : "-codemode"],
        codemode: { mode: codemodeMode === "only" ? ("only" as const) : ("on" as const) },
        compaction: { enabled: false },
        retry: { enabled: false },
      };
      const services = await createAgentSessionServices({
        cwd: directory,
        agentDir: directory,
        modelRuntime,
        settingsManager: SettingsManager.inMemory(document),
        resourceLoaderOptions: {
          noExtensions: true,
          noSkills: true,
          noContextFiles: true,
          noThemes: true,
          noPromptTemplates: true,
          additionalExtensionPaths: [
            fileURLToPath(new URL("./fixtures/observer-extension.ts", import.meta.url)),
            ...(combined
              ? [
                  ...["pi-context-management", "pi-minimal-subagents"].map((name) =>
                    fileURLToPath(new URL(`../../${name}/src/index.ts`, import.meta.url)),
                  ),
                  "builtin:codemode",
                ]
              : []),
            fileURLToPath(new URL("../src/index.ts", import.meta.url)),
          ],
          extensionFactories: combined
            ? [{ name: "codemode", factory: createCodemodeExtension(), builtin: true }]
            : [],
        },
      });
      const model = modelRuntime.getModel("observer-fixture", "model");
      if (!model) throw new Error("Missing offline model");
      const created = await createAgentSessionFromServices({
        services,
        model,
        sessionManager: SessionManager.create(directory, join(directory, "sessions")),
      });
      const runtime = new AgentSessionRuntime(created.session, services, async () => {
        throw new Error("No replacement");
      });
      runtimes.push(runtime);
      await runtime.session.bindExtensions({ mode: "print" });
      await runtime.session.prompt("Do this task.");
    }
    expect(reviewRequests).toHaveLength(1);
    expect(mainRequests).toHaveLength(2);
    const [disabledRequest, enabledRequest] = mainRequests;
    if (!disabledRequest || !enabledRequest) throw new Error("Missing observed requests");
    // Enabled Advisor leaves system prompt and messages identical, adding only advisor_ask.
    expect(enabledRequest.systemPrompt).toEqual(disabledRequest.systemPrompt);
    expect(enabledRequest.messages).toEqual(disabledRequest.messages);
    if (codemodeMode === "only") {
      expect(enabledRequest.tools?.map((tool) => tool.name)).toEqual(
        disabledRequest.tools?.map((tool) => tool.name),
      );
      expect(enabledRequest.tools?.find((tool) => tool.name === "codemode")?.description).toContain(
        "advisor_ask",
      );
    } else {
      expect(enabledRequest.tools?.slice(0, disabledRequest.tools?.length)).toEqual(
        disabledRequest.tools,
      );
      expect(enabledRequest.tools?.at(-1)).toMatchObject({
        name: "advisor_ask",
        parameters: {
          additionalProperties: false,
          properties: { message: { minLength: 1, type: "string" } },
          required: ["message"],
          type: "object",
        },
      });
    }

    for (const runtime of runtimes) await runtime.session.prompt("/advisor off");
    for (const runtime of runtimes)
      await runtime.session.prompt("Continue with on-demand advice disabled.");
    expect(mainRequests).toHaveLength(4);
    const [disabledFollowUp, enabledFollowUp] = mainRequests.slice(2);
    const codemodeLast = (tools: NonNullable<Context["tools"]> = []) => [
      ...tools.filter((tool) => tool.name !== "codemode"),
      ...tools.filter((tool) => tool.name === "codemode"),
    ];
    expect({ ...enabledFollowUp, messages: conversation(enabledFollowUp?.messages) }).toEqual({
      ...disabledFollowUp,
      messages: conversation(disabledFollowUp?.messages),
      ...(codemodeMode === "only" && { tools: codemodeLast(disabledFollowUp?.tools) }),
    });
    const disabledState = sessionState(runtimes[0]);
    const disabledCodemode = disabledState.tools.find((tool) => tool.name === "codemode");
    expect(sessionState(runtimes[1])).toEqual(
      codemodeMode === "only"
        ? {
            ...disabledState,
            tools: [
              ...disabledState.tools.filter((tool) => tool !== disabledCodemode),
              disabledCodemode,
            ],
          }
        : disabledState,
    );
    expect(sessionTranscript(runtimes[1])?.filter(isSystem).slice(1)).toEqual([
      {
        role: "system",
        content: "",
        timestamp: expect.any(Number),
        ...(codemodeMode === "only"
          ? {
              toolsAdded: [disabledCodemode],
              toolsRemoved: [{ name: "codemode" }, { name: "advisor_ask" }],
            }
          : { toolsRemoved: [{ name: "advisor_ask" }] }),
      },
    ]);
  },
  20_000,
);
