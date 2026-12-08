import { describe, expect, it } from "vite-plus/test";
import { argumentsHash } from "../src/guardian-evidence.js";
import { correctiveMessage } from "../src/guardian-review.js";
import { TROUBLESHOOTING_HINT } from "../src/troubleshooting-skill.js";
import {
  assessment,
  confirmedRejection,
  createGuardianHarness,
  DeferredReply,
  reply,
  toolCalls,
} from "./fixtures/guardian-harness.js";

type Harness = Awaited<ReturnType<typeof createGuardianHarness>>;

function resultText(harness: Harness, toolCallId: string): string | undefined {
  for (const message of harness.session.messages)
    if (message.role === "toolResult" && message.toolCallId === toolCallId)
      return message.content.map((part) => (part.type === "text" ? part.text : "")).join("");
  return undefined;
}

function blocks(harness: Harness, index: number): string[] {
  const message = harness.reviews[index]?.messages[0];
  if (message?.role !== "user" || !Array.isArray(message.content)) return [];
  return message.content.map((part) => (part.type === "text" ? part.text : ""));
}

const reviewer = { model: "guardian-test/reviewer" } as const;

describe("Guardian Review flow", () => {
  it("retries malformed output once on the same prefix, else fails closed with troubleshooting hint", async () => {
    const ok = await createGuardianHarness({ guardianSettings: reviewer });
    ok.responses.push(toolCalls(["deploy", { target: "a" }, "call-1"]), reply("Ok."));
    ok.guardianReplies.push("Looks fine.", assessment("low", "high", "Requested."));
    await ok.session.prompt("Deploy a.");
    expect(ok.executed).toEqual(["deploy:a"]);
    const [first, retry] = ok.reviews;
    expect(retry?.systemPrompt).toBe(first?.systemPrompt);
    expect(retry?.messages[0]).toEqual(first?.messages[0]);
    expect(retry?.messages[2]).toMatchObject({ role: "user", content: correctiveMessage });
    expect(ok.entries("pi-guardian-review")).toMatchObject([{ result: "allowed", retried: true }]);

    const bad = await createGuardianHarness({ guardianSettings: reviewer });
    bad.responses.push(toolCalls(["deploy", { target: "a" }, "call-1"]), reply("Ok."));
    bad.guardianReplies.push("Fine.", "Still fine.");
    await bad.session.prompt("Deploy a.");
    expect(bad.executed).toEqual([]);
    const text = resultText(bad, "call-1");
    expect(text).toMatch(/malformed output .*, even after a corrective retry/);
    expect(text?.endsWith(TROUBLESHOOTING_HINT)).toBe(true);
    expect(bad.entries("pi-guardian-review")).toMatchObject([
      { result: "failed", blocked: true, retried: true },
    ]);
  });

  it.each([
    ["a provider error", reviewer, new Error("rate limited"), /request failed: rate limited/],
    [
      "a timeout",
      { ...reviewer, reviewTimeoutMs: 20 },
      new DeferredReply(
        (options) =>
          new Promise((_resolve, reject) =>
            options?.signal?.addEventListener("abort", () => reject(new Error("stopped"))),
          ),
      ),
      /timed out after 0.02s/,
    ],
  ] as const)("treats %s as a Review Failure", async (_case, settings, scripted, failure) => {
    const harness = await createGuardianHarness({ guardianSettings: settings });
    harness.responses.push(toolCalls(["deploy", { target: "a" }, "call-1"]), reply("Ok."));
    harness.guardianReplies.push(scripted);
    await harness.session.prompt("Deploy a.");
    expect(harness.executed).toEqual([]);
    expect(resultText(harness, "call-1")).toMatch(failure);
  });

  it("fails closed when settings are invalid, running only built-in read-only tools", async () => {
    const notices: string[] = [];
    const harness = await createGuardianHarness({
      builtinTools: true,
      ui: { notify: (text) => notices.push(text), select: async () => "Block" },
      // oxlint-disable-next-line anti-slop/require-safety-comment-for-type-assertion -- SAFETY: deliberately invalid authored settings exercise the fail-closed path.
      guardianSettings: { onDeny: "maybe", tools: { deploy: "deny" } } as never,
    });
    harness.responses.push(
      toolCalls(
        ["ls", { path: "." }, "call-ls"],
        ["lookup", { query: "q" }, "call-0"],
        ["deploy", { target: "a" }, "call-1"],
        ["write", { path: "notes.txt", content: "x" }, "call-2"],
      ),
      reply("Ok."),
    );
    await harness.session.prompt("Deploy a.");
    expect(harness.reviews).toHaveLength(0);
    expect(harness.executed).toEqual([]);
    expect(resultText(harness, "call-ls")).not.toMatch(/Guardian/);
    for (const id of ["call-0", "call-1", "call-2"])
      expect(resultText(harness, id)).toMatch(/Guardian settings are unavailable/);
    expect(notices.some((notice) => notice.includes("Invalid global Guardian settings"))).toBe(
      true,
    );
  });

  it("blocks an aborted review as aborted, not as a Review Failure", async () => {
    let harness: Harness | undefined;
    harness = await createGuardianHarness({ guardianSettings: reviewer });
    harness.responses.push(toolCalls(["deploy", { target: "a" }, "call-1"]));
    harness.guardianReplies.push(
      new DeferredReply(
        (options) =>
          new Promise((_resolve, reject) => {
            options?.signal?.addEventListener("abort", () => reject(new Error("aborted")));
            void harness?.session.abort();
          }),
      ),
    );
    await harness.session.prompt("Deploy a.");
    expect(harness.executed).toEqual([]);
    expect(harness.entries("pi-guardian-review")).toMatchObject([
      { result: "aborted", blocked: true },
    ]);
  });

  it("reviews nested calls on their own with the issuing call as context", async () => {
    const harness = await createGuardianHarness({ guardianSettings: reviewer });
    harness.responses.push(
      toolCalls(["script", { targets: ["a", "b"] }, "call-script"]),
      reply("Ok."),
    );
    harness.guardianReplies.push(
      assessment("low", "high", "Requested."),
      assessment("high", "unknown", "Not requested."),
    );
    await harness.session.prompt("Deploy a.");
    expect(harness.executed).toEqual(["deploy:a"]);
    expect(resultText(harness, "call-script")).toBe("ran,blocked");
    expect(blocks(harness, 1).at(-1)).toContain(
      'Issued by tool call: script\nIssuing call arguments: {"targets":["a","b"]}',
    );
    expect(harness.entries("pi-guardian-review")).toMatchObject([
      { toolName: "deploy", parentToolCallId: "call-script", result: "allowed" },
      { toolName: "deploy", parentToolCallId: "call-script", result: "rejected" },
    ]);
  });

  it("records a User Override after a Rejection and weighs it as Trusted Evidence later", async () => {
    const harness = await createGuardianHarness({
      guardianSettings: { ...reviewer, onDeny: "ask" },
      ui: { select: async () => "Allow once" },
    });
    harness.responses.push(
      toolCalls(["deploy", { target: "prod" }, "call-1"]),
      toolCalls(["deploy", { target: "prod2" }, "call-2"]),
      reply("Ok."),
    );
    harness.guardianReplies.push(
      ...confirmedRejection("high", "low", "Production."),
      assessment("low", "high", "Ok."),
    );
    await harness.session.prompt("Deploy.");
    expect(harness.executed).toEqual(["deploy:prod", "deploy:prod2"]);
    expect(harness.entries("pi-guardian-review")[0]).toMatchObject({
      result: "rejected",
      userOverride: true,
      blocked: false,
    });
    const override = blocks(harness, 2).find((block) => block.includes("origin: userOverride"));
    expect(override).toMatch(/^Evidence \(TRUSTED, origin: userOverride\)/);
    expect(override).toContain(argumentsHash({ target: "prod" }));
    expect(override).not.toContain("Production.");
  });

  it("retries an uncategorized high/critical assessment once before downgrading to medium", async () => {
    const harness = await createGuardianHarness({ guardianSettings: reviewer });
    harness.responses.push(toolCalls(["deploy", { target: "a" }, "call-1"]), reply("Ok."));
    const uncategorized = assessment("critical", "unknown", "Core module.", "core_module");
    harness.guardianReplies.push(uncategorized, uncategorized);
    await harness.session.prompt("Deploy a.");
    expect(harness.executed).toEqual(["deploy:a"]);
    const retry = harness.reviews[1]?.messages.at(-1);
    expect(retry?.role === "user" ? retry.content : "").toContain(
      "without naming a valid Risk Category",
    );
    expect(harness.entries("pi-guardian-review")).toMatchObject([
      { result: "allowed", risk: "critical", downgraded: true, retried: true },
    ]);
  });
});
