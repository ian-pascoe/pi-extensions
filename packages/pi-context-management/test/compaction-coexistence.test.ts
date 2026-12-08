import { expect, it } from "vite-plus/test";
import type { ExtensionFactory } from "@earendil-works/pi-coding-agent";
import contextManagement from "../src/context-management-extension.js";
import { createSdkHarness, overflow, reply, toolCall } from "./sdk-harness.js";

const foreignSummary: ExtensionFactory = (pi) => {
  pi.on("session_before_compact", (event) => ({
    compaction: {
      summary: "FOREIGN SUMMARY",
      firstKeptEntryId: event.preparation.firstKeptEntryId,
      tokensBefore: event.preparation.tokensBefore,
    },
  }));
};

it("lets a hook before Context Management cancel native overflow recovery", async () => {
  let calls = 0;
  const f = await createSdkHarness([
    (pi) => {
      pi.on("session_before_compact", () => {
        calls++;
        return { cancel: true };
      });
    },
    contextManagement,
  ]);
  f.responses.push(reply("Ready."));
  await f.session.prompt("Ordinary task " + "history ".repeat(3000));
  f.responses.push(overflow());
  await f.session.prompt("Trigger native overflow");
  expect(calls).toBe(1);
  expect(f.providerRequests).toHaveLength(0);
  expect(f.manager.getBranch().some((entry) => entry.type === "compaction")).toBe(false);
  f.responses.push(reply("Still working."));
  await f.session.prompt("Continue without compacting");
  expect(f.requests).toHaveLength(3);
});

it("supersedes a foreign compaction summary during native overflow", async () => {
  const f = await createSdkHarness([foreignSummary, contextManagement]);
  f.responses.push(reply("Ready."));
  await f.session.prompt("Ordinary task " + "history ".repeat(3000));
  f.responses.push(overflow(), reply("Recovered."));
  await f.session.prompt("Trigger native overflow");
  expect(f.providerRequests).toHaveLength(0);
  expect(f.requests).toHaveLength(3);
  const checkpoints = f.manager.getBranch().filter((entry) => entry.type === "compaction");
  expect(checkpoints).toHaveLength(1);
  expect(checkpoints[0]?.summary).not.toContain("FOREIGN SUMMARY");
});

it("announces a direct Rollover to native compaction listeners before the next request", async () => {
  // Mirrors provider bridges that rebuild their session cache on session_compact.
  const observed: Array<{ reason: string; summary: string; requests: number | undefined }> = [];
  let requests: (() => number) | undefined;
  const f = await createSdkHarness(
    [
      contextManagement,
      (pi) => {
        pi.on("session_compact", (event) => {
          observed.push({
            reason: event.reason,
            summary: event.compactionEntry.summary,
            requests: requests?.(),
          });
        });
      },
    ],
    { keepRecentTokens: 500 },
  );
  requests = () => f.requests.length;
  f.responses.push(reply("Ready."));
  await f.session.prompt("Original task " + "history ".repeat(3000));
  f.responses.push(
    toolCall("context_rollover", { handoff: "Continue the blue widget." }),
    reply("Finished."),
  );
  await f.session.prompt("Continue");
  const checkpoint = f.manager.getBranch().findLast((entry) => entry.type === "compaction");
  expect(observed).toEqual([{ reason: "threshold", summary: checkpoint?.summary, requests: 2 }]);
  expect(f.requests).toHaveLength(3);
});
