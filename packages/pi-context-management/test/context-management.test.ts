import { describe, expect, it } from "vite-plus/test";
import contextManagement from "../src/context-management-extension.js";
import { createSdkHarness, reply, toolCall } from "./sdk-harness.js";

describe("Context Windows through the Pi SDK", () => {
  it("prepares fresh Notes and a Handoff, then pauses manual compaction", async () => {
    const f = await createSdkHarness([contextManagement]);
    await f.session.bindExtensions({ mode: "tui" });
    f.responses.push(reply("Ready."));
    await f.session.prompt("Original task " + "history ".repeat(3000));
    f.responses.push(
      toolCall("context_notes", {
        action: "write",
        name: "task",
        content: "Pending decision preserved.",
      }),
      toolCall("context_rollover", { handoff: "Fresh Handoff: resolve the pending decision." }),
    );
    await expect(f.session.compact("preserve the pending decision")).rejects.toThrow(
      "Compaction cancelled",
    );
    await expect.poll(() => f.requests.length).toBe(3);
    await f.session.waitForIdle();
    expect(JSON.stringify(f.requests[1])).toContain("preserve the pending decision");
    const checkpoints = f.manager.getBranch().filter((entry) => entry.type === "compaction");
    expect(checkpoints).toHaveLength(1);
    expect(checkpoints[0]?.summary).toContain("Fresh Handoff: resolve the pending decision.");
    expect(f.providerRequests).toEqual([]);
    expect(f.session.messages).toEqual(f.manager.buildSessionContext().messages);
  });

  it("upgrades in-flight automatic preparation to pause for /rollover", async () => {
    let enterPreparation: (() => void) | undefined;
    let releasePreparation: (() => void) | undefined;
    const preparationStarted = new Promise<void>((resolve) => {
      enterPreparation = resolve;
    });
    const preparationGate = new Promise<void>((resolve) => {
      releasePreparation = resolve;
    });
    const f = await createSdkHarness([
      (pi) => {
        pi.on("context", async (event) => {
          if (!JSON.stringify(event.messages).includes("Prepare a Context Rollover")) return;
          enterPreparation?.();
          await preparationGate;
        });
      },
      contextManagement,
    ]);
    f.responses.push(
      reply("Ready.", 199_700),
      toolCall("context_rollover", { handoff: "Fresh automatic Handoff." }),
      toolCall("context_rollover", { handoff: "Fresh Handoff with the late decision." }),
    );
    const running = f.session.prompt("Original task");
    await preparationStarted;
    await f.session.prompt("/rollover preserve the late decision");
    releasePreparation?.();
    await running;
    await f.session.waitForIdle();
    expect(f.requests).toHaveLength(3);
    const checkpoints = f.manager.getBranch().filter((entry) => entry.type === "compaction");
    expect(checkpoints).toHaveLength(1);
    expect(checkpoints[0]?.summary).toContain("Fresh Handoff with the late decision.");
    expect(JSON.stringify(f.requests[2])).toContain("preserve the late decision");
  });

  it.each([
    { label: "default (0)", tailTokens: undefined, kept: false },
    { label: "configured tailTokens", tailTokens: 20_000, kept: true },
  ])(
    "sizes the normal Rollover Tail from contextManagement.tailTokens, not keepRecentTokens: $label",
    async ({ tailTokens, kept }) => {
      const f = await createSdkHarness([contextManagement], {
        keepRecentTokens: 20_000,
        contextSettings: tailTokens === undefined ? undefined : { tailTokens },
      });
      f.responses.push(reply("EARLIER-REPLY"));
      await f.session.prompt("EARLIER-TURN");
      f.responses.push(
        toolCall("context_rollover", { handoff: "Continue from the Handoff." }),
        reply("Continued."),
      );
      await f.session.prompt("Roll over now");
      const fresh = JSON.stringify(f.requests.at(-1)!.messages);
      expect(fresh.includes("EARLIER-TURN")).toBe(kept);
      expect(fresh.includes("EARLIER-REPLY")).toBe(kept);
      expect(fresh).toContain("Continue from the Handoff.");
      expect(f.providerRequests).toEqual([]);
      expect(f.extensionErrors).toEqual([]);
    },
  );
});
