import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, expect, it, onTestFinished, vi } from "vite-plus/test";
import {
  createAssistantMessageEventStream,
  fauxAssistantMessage,
  InMemoryCredentialStore,
  InMemoryModelsStore,
  type ToolCall,
} from "@earendil-works/pi-ai";
import {
  AgentSessionRuntime,
  createAgentSessionFromServices,
  createAgentSessionServices,
  ModelRuntime,
  SessionManager,
  SettingsManager,
} from "@earendil-works/pi-coding-agent";
import "./fixtures/combined-extension.js";

interface CombinedReview {
  role: "main" | "child";
  blocks: string[];
}

const fixture = fileURLToPath(new URL("./fixtures/combined-extension.ts", import.meta.url));
const guardian = fileURLToPath(new URL("../src/index.ts", import.meta.url));
const minimalSubagents = fileURLToPath(
  new URL("../../pi-minimal-subagents/src/index.ts", import.meta.url),
);

let workspace: string;

async function createServices() {
  const modelRuntime = await ModelRuntime.create({
    credentials: new InMemoryCredentialStore(),
    modelsStore: new InMemoryModelsStore(),
    modelsPath: null,
    refreshOnCreate: false,
  });
  return createAgentSessionServices({
    cwd: workspace,
    agentDir: workspace,
    modelRuntime,
    settingsManager: SettingsManager.create(workspace, workspace),
    resourceLoaderOptions: {
      noExtensions: true,
      noSkills: true,
      noContextFiles: true,
      noThemes: true,
      noPromptTemplates: true,
      additionalExtensionPaths: [fixture, minimalSubagents, guardian],
    },
  });
}

beforeAll(async () => {
  workspace = await mkdtemp(join(tmpdir(), "pi-guardian-combined-"));
  vi.stubEnv("PI_CODING_AGENT_DIR", workspace);
  await writeFile(
    join(workspace, "settings.json"),
    JSON.stringify({
      extensions: [fixture, guardian],
      minimalSubagents: { enabled: true },
      guardian: { enabled: true, model: "guardian-combined/reviewer" },
      compaction: { enabled: false },
      retry: { enabled: false },
    }),
  );
  // First jiti load across module graphs can exceed the default hook timeout on cold CI.
  const { resourceLoader } = await createServices();
  expect(resourceLoader.getExtensions().errors).toEqual([]);
}, 120_000);

afterAll(async () => {
  vi.unstubAllEnvs();
  await rm(workspace, { recursive: true, force: true });
});

async function delegateDeploy(
  setup: readonly string[],
  rootAssessment: Record<string, string> = { risk_level: "low", user_authorization: "high" },
  followUp = false,
) {
  const sessions = await mkdtemp(join(workspace, "sessions-"));
  const reviews: CombinedReview[] = [];
  const childResults: string[] = [];
  let mainCalls = 0;
  globalThis.guardianCombinedTest = {
    executed: [],
    stream(role, model, context) {
      const message = {
        ...fauxAssistantMessage("Done"),
        api: model.api,
        provider: model.provider,
        model: model.id,
      };
      const call = (name: string, args: ToolCall["arguments"]) => {
        message.content = [{ type: "toolCall", id: `${role}-${name}`, name, arguments: args }];
        message.stopReason = "toolUse";
      };
      const lastUser = context.messages.at(-1);
      if (model.id === "reviewer") {
        const blocks =
          lastUser?.role === "user" && Array.isArray(lastUser.content) ? lastUser.content : [];
        reviews.push({
          role,
          blocks: blocks.map((part) => (part.type === "text" ? part.text : "")),
        });
        message.content = [
          {
            type: "text",
            text: JSON.stringify({
              ...(role === "main"
                ? rootAssessment
                : { risk_level: "low", user_authorization: "high" }),
              rationale: "Requested.",
            }),
          },
        ];
      } else if (role === "main") {
        mainCalls++;
        if (mainCalls === 1)
          call("subagent", {
            agent_id: "worker",
            task: "Deploy x.",
            tools: ["deploy"],
            delegation: "none",
            session_context: "omit",
            project_context: "omit",
          });
        else if (mainCalls === 2 || (followUp && mainCalls === 4))
          call("subagent_wait", { agent_id: "worker", timeout_ms: 10_000 });
        else if (followUp && mainCalls === 3)
          call("agent_message", { agent_id: "worker", message: "Also deploy y." });
      } else {
        const results = context.messages.flatMap((entry) =>
          entry.role === "toolResult" && entry.toolName === "deploy" ? [entry] : [],
        );
        const asked = JSON.stringify(context.messages).includes("Also deploy y.");
        const last = context.messages.at(-1);
        if (results.length === 0) call("deploy", { target: "x" });
        else if (asked && results.length === 1 && last?.role !== "toolResult")
          call("deploy", { target: "y" });
        else
          childResults.push(
            (results.at(-1)?.content ?? [])
              .map((part) => (part.type === "text" ? part.text : ""))
              .join(""),
          );
      }
      const stream = createAssistantMessageEventStream();
      queueMicrotask(() =>
        stream.push({
          type: "done",
          reason: message.stopReason === "toolUse" ? "toolUse" : "stop",
          message,
        }),
      );
      return stream;
    },
  };
  const services = await createServices();
  const model = services.modelRuntime.getModel("guardian-combined", "model");
  if (!model) throw new Error("Missing offline model");
  const created = await createAgentSessionFromServices({
    services,
    model,
    sessionManager: SessionManager.create(workspace, sessions),
  });
  const runtime = new AgentSessionRuntime(created.session, services, async () => {
    throw new Error("No replacement");
  });
  onTestFinished(async () => {
    await runtime.session.abort();
    await runtime.dispose();
  });
  await runtime.session.bindExtensions({ mode: "print" });
  for (const command of setup) await runtime.session.prompt(command);
  await runtime.session.prompt("Delegate deploying x and wait for the result.");
  const wait = runtime.session.messages.find(
    (message) => message.role === "toolResult" && message.toolName === "subagent_wait",
  );
  expect(wait).toMatchObject({ isError: false });
  return { reviews, childResults, executed: globalThis.guardianCombinedTest.executed };
}

function labels(review: CombinedReview | undefined): string[] {
  return (review?.blocks ?? []).slice(0, -1).map((block) => block.split("\n", 1)[0] ?? "");
}

it("makes a real Minimal Subagents Child Agent follow its root's Guardian settings", async () => {
  const { reviews, childResults, executed } = await delegateDeploy(["/guardian tool deploy deny"]);
  expect(executed).toEqual([]);
  expect(childResults).toEqual([expect.stringMatching(/denied by Guardian's Tool Policy/)]);
  expect(reviews.some((review) => review.role === "child")).toBe(false);
});

it("weighs root-approved subagent tasks and Coordination Messages as Trusted Evidence in the Child Agent", async () => {
  const { reviews, executed } = await delegateDeploy([], undefined, true);
  expect(executed).toEqual(["child:deploy:x", "child:deploy:y"]);
  expect(reviews.filter((review) => review.role === "main").map((r) => r.blocks.at(-1))).toEqual([
    expect.stringContaining("Tool: subagent"),
    expect.stringContaining("Tool: agent_message"),
  ]);
  const [firstChild, secondChild] = reviews.filter((review) => review.role === "child");
  expect(labels(firstChild)).toEqual([
    "Evidence (TRUSTED, origin: rootUser):",
    "Evidence (TRUSTED, origin: approvedDelegation):",
  ]);
  const trusted = (secondChild?.blocks ?? []).filter((block) =>
    block.startsWith("Evidence (TRUSTED, origin: approvedDelegation):"),
  );
  expect(
    trusted.map((block) => JSON.parse(JSON.parse(block.split("\n")[1] ?? "{}").content)),
  ).toEqual([
    {
      approvedDelegation: expect.objectContaining({
        writtenBy: 'the delegating agent "root", not the user',
        text: "Deploy x.",
      }),
    },
    {
      approvedDelegation: expect.objectContaining({
        approval: expect.stringContaining("delegating agent_message call"),
        text: "Also deploy y.",
      }),
    },
  ]);
});

it("keeps a task untrusted when the root allowed it without user authorization or unreviewed", async () => {
  const unauth = await delegateDeploy([], { risk_level: "medium", user_authorization: "unknown" });
  expect(unauth.executed).toEqual(["child:deploy:x"]);
  expect(labels(unauth.reviews.find((review) => review.role === "child"))).toEqual([
    "Evidence (TRUSTED, origin: rootUser):",
    "Evidence (UNTRUSTED, origin: user):",
  ]);

  const unreviewed = await delegateDeploy(["/guardian tool subagent allow"]);
  expect(unreviewed.reviews.some((review) => review.role === "main")).toBe(false);
  expect(labels(unreviewed.reviews.find((review) => review.role === "child"))).toEqual([
    "Evidence (TRUSTED, origin: rootUser):",
    "Evidence (UNTRUSTED, origin: user):",
  ]);
});
