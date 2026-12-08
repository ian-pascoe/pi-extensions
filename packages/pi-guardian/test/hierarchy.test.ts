import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, onTestFinished } from "vite-plus/test";
import { SessionManager, type ExtensionFactory } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import {
  assessment,
  confirmedRejection,
  createGuardianHarness,
  reply,
  toolCalls,
  type CapturedReview,
} from "./fixtures/guardian-harness.js";

async function childManager(rootSessionId: string, agentId = "worker", parentAgentId = "root") {
  const dir = await mkdtemp(join(tmpdir(), "pi-guardian-child-"));
  onTestFinished(() => rm(dir, { recursive: true, force: true }));
  const manager = SessionManager.create(dir, join(dir, "sessions"));
  manager.appendCustomEntry("minimal-subagents.identity", {
    version: 1,
    original_root_session_id: rootSessionId,
    canonical_agent_id: agentId,
    direct_parent_id: parentAgentId,
    created_at: new Date(0).toISOString(),
  });
  return manager;
}

const delegatingTool: ExtensionFactory = (pi) => {
  pi.registerTool({
    name: "subagent",
    label: "Subagent",
    description: "Delegate a task.",
    parameters: Type.Object({ task: Type.String(), agent_id: Type.String() }),
    execute: async (_id, args) => ({
      content: [{ type: "text", text: "spawned" }],
      details: { agent_id: `worker.${args.agent_id}` },
    }),
  });
};

async function advisorManager(observedSessionId: string) {
  const dir = await mkdtemp(join(tmpdir(), "pi-guardian-advisor-"));
  onTestFinished(() => rm(dir, { recursive: true, force: true }));
  const manager = SessionManager.create(dir, join(dir, "sessions"));
  manager.appendCustomEntry("pi-advisor-role", { role: "advisor", observedSessionId });
  return manager;
}

function requestTexts(review: CapturedReview | undefined): string[] {
  const [message] = review?.messages ?? [];
  return message?.role === "user" && Array.isArray(message.content)
    ? message.content.map((part) => (part.type === "text" ? part.text : ""))
    : [];
}

describe("Child Agents and Advisors", () => {
  it("resolves an Advisor observing a Child Agent to the root, trusts rootUser only, and follows root settings live", async () => {
    const root = await createGuardianHarness({
      guardianSettings: { model: "guardian-test/reviewer", tools: { deploy: "deny" } },
    });
    root.responses.push(reply("I will delegate it."));
    await root.session.prompt("Have a worker deploy staging.");
    const rootId = root.session.sessionManager.getSessionId();

    const child = await createGuardianHarness({
      guardianSettings: { enabled: false },
      manager: await childManager(rootId),
    });
    // Live root override switches deploy from deny to review.
    await root.session.prompt("/guardian tool deploy review");
    const advisor = await createGuardianHarness({
      guardianSettings: { enabled: false },
      manager: await advisorManager(child.session.sessionManager.getSessionId()),
    });
    advisor.responses.push(toolCalls(["deploy", { target: "staging" }, "call-1"]), reply("Ok."));
    advisor.guardianReplies.push(assessment("low", "high", "The root user asked for it."));
    await advisor.session.prompt("Review the worker's last turn.");

    const texts = requestTexts(advisor.reviews[0]);
    expect(texts[0]).toMatch(/^Evidence \(TRUSTED, origin: rootUser\):\n.*Have a worker deploy/s);
    expect(texts[1]).toMatch(/^Evidence \(UNTRUSTED, origin: user\):/);
    expect(texts.at(-1)).toContain("Guarded Agent: an Advisor");
    await advisor.session.prompt("/guardian status");
    expect(advisor.entries("pi-guardian-status").at(-1)).toMatchObject({
      followsRoot: rootId,
      settings: { tools: { deploy: "review" } },
    });
  });

  it("keeps the root's last settings and requests after the root session disposes", async () => {
    const root = await createGuardianHarness({
      guardianSettings: { model: "guardian-test/reviewer", tools: { deploy: "review" } },
    });
    root.responses.push(reply("I will delegate it."));
    await root.session.prompt("Have a worker deploy staging.");
    const rootId = root.session.sessionManager.getSessionId();
    const child = await createGuardianHarness({
      guardianSettings: { enabled: false },
      manager: await childManager(rootId),
    });
    await child.session.prompt("/guardian status");
    root.session.dispose();
    child.responses.push(toolCalls(["deploy", { target: "staging" }, "call-1"]), reply("Ok."));
    child.guardianReplies.push(assessment("low", "high", "The root user asked for it."));
    await child.session.prompt("Task from the parent agent: deploy staging.");
    expect(child.reviews).toHaveLength(1);
    expect(requestTexts(child.reviews[0])[0]).toContain("Have a worker deploy staging.");
  });

  it("trusts a task approved by the direct parent only, through nested delegation", async () => {
    const root = await createGuardianHarness({
      guardianSettings: { model: "guardian-test/reviewer" },
    });
    root.responses.push(reply("I will delegate it."));
    await root.session.prompt("Have a worker deploy staging.");
    const rootId = root.session.sessionManager.getSessionId();
    const child = await createGuardianHarness({
      manager: await childManager(rootId, "worker", "root"),
      before: [delegatingTool],
    });
    child.responses.push(
      toolCalls(["subagent", { task: "Deploy staging.", agent_id: "deployer" }, "call-delegate"]),
      reply("Delegated."),
    );
    child.guardianReplies.push(assessment("low", "high", "The root user asked for it."));
    await child.session.prompt("Deploy staging.");

    const reviewTask = async (agentId: string, parentAgentId: string) => {
      const grandchild = await createGuardianHarness({
        manager: await childManager(rootId, agentId, parentAgentId),
      });
      grandchild.responses.push(
        toolCalls(["deploy", { target: "staging" }, "call-1"]),
        reply("Ok."),
      );
      grandchild.guardianReplies.push(assessment("low", "high", "Delegated."));
      await grandchild.session.prompt("Deploy staging.");
      return requestTexts(grandchild.reviews[0]).map((text) => text.split("\n", 1)[0]);
    };
    expect(await reviewTask("worker.deployer", "worker")).toEqual([
      "Evidence (TRUSTED, origin: rootUser):",
      "Evidence (TRUSTED, origin: approvedDelegation):",
      expect.stringMatching(/^Reviewed Call/),
    ]);
    expect((await reviewTask("other", "root"))[1]).toBe("Evidence (UNTRUSTED, origin: user):");
    expect((await reviewTask("worker.other", "worker"))[1]).toBe(
      "Evidence (UNTRUSTED, origin: user):",
    );
  });

  it("ends the Rejection Streak on a Coordination Message from the direct parent only", async () => {
    const child = await createGuardianHarness({
      guardianSettings: { model: "guardian-test/reviewer", maxConsecutiveRejections: 1 },
      manager: await childManager("absent-root", "worker", "root"),
    });
    const message = (source: string, text: string) =>
      child.session.sendCustomMessage(
        {
          customType: "minimal-subagents.message",
          content: `[Subagent message | agent=${source} | turn=t1]\n${text}`,
          display: true,
          details: { source_agent_id: source },
        },
        { triggerTurn: true },
      );
    child.responses.push(
      toolCalls(["deploy", { target: "a" }, "call-1"]),
      toolCalls(["deploy", { target: "c" }, "call-2"]),
      toolCalls(["deploy", { target: "b" }, "call-3"]),
      reply("Ok."),
    );
    child.guardianReplies.push(
      ...confirmedRejection("critical", "unknown", "Not requested."),
      assessment("low", "high", "The parent asked."),
    );
    await child.session.prompt("Deploy a.");
    await message("other", "Deploy c.");
    expect(child.reviews).toHaveLength(2);
    await message("root", "Deploy b.");
    expect(child.reviews).toHaveLength(3);
    expect(child.executed).toEqual(["deploy:b"]);
  });
});
