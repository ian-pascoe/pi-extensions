import { describe, expect, it } from "vite-plus/test";
import { SettingsManager } from "@earendil-works/pi-coding-agent";
import contextManagement from "../src/context-management-extension.js";
import { createSdkHarness, reply, toolCall } from "./sdk-harness.js";

/** The `contextManagement` block of one settings file. */
interface ContextSettings {
  maxContextTokens?: number;
}

async function harness(
  global: ContextSettings | undefined,
  project: ContextSettings | undefined,
  options: { trusted?: boolean | undefined; contextWindow?: number | undefined } = {},
) {
  const settings = SettingsManager.fromStorage(
    {
      withLock(scope, fn) {
        fn(
          JSON.stringify({
            contextManagement: scope === "global" ? global : project,
            compaction: { enabled: true, reserveTokens: 512, keepRecentTokens: 1 },
            retry: { enabled: false },
          }),
        );
      },
    },
    { projectTrusted: options.trusted ?? true },
  );
  return createSdkHarness([contextManagement], {
    settings,
    contextWindow: options.contextWindow ?? 1_000_000,
  });
}

describe("Context Limit", () => {
  it.each([
    {
      label: "trusted project over global",
      global: { maxContextTokens: 272_000 },
      project: { maxContextTokens: 300_000 },
      limit: 300_000,
    },
    {
      label: "untrusted project ignored",
      global: undefined,
      project: { maxContextTokens: 300_000 },
      trusted: false,
      limit: 400_000,
    },
    {
      label: "smaller declared window",
      global: undefined,
      project: undefined,
      contextWindow: 200_000,
      limit: 200_000,
    },
  ])(
    "sets the Context Limit Pi accounts against: $label",
    async ({ global, project, trusted, contextWindow, limit }) => {
      const f = await harness(global, project, { trusted, contextWindow });
      expect(f.session.model?.contextWindow).toBe(limit);
      expect(f.session.getContextUsage()?.contextWindow).toBe(limit);
      expect(f.extensionErrors).toEqual([]);
    },
  );

  it("starts Pi's threshold Rollover preparation at the limit, not the declared window", async () => {
    const f = await harness(undefined, undefined);
    f.responses.push(reply("Existing work", 399_700), reply("Prepared"));
    await f.session.prompt("Original task");
    expect(f.requests).toHaveLength(2);
    expect(JSON.stringify(f.requests[1]?.messages)).toContain("Prepare a Context Rollover");
    expect(f.providerRequests).toEqual([]);
  });

  it("sends the declared model, so the provider's output clamp keeps its real headroom", async () => {
    const f = await harness(undefined, undefined);
    const stream = f.session.agent.streamFunction;
    const requested: number[] = [];
    f.session.agent.streamFunction = (model, context, options) => {
      requested.push(model.contextWindow);
      return stream(model, context, options);
    };
    // A tool turn makes a second request in the same run, after Pi resets the turn's model.
    f.responses.push(toolCall("context_notes", { action: "list" }), reply("Done"));
    await f.session.prompt("Task");
    expect(requested).toEqual([1_000_000, 1_000_000]);
  });
});
