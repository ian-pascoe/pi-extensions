import { expect, test } from "vite-plus/test";
import contextManagement from "../src/context-management-extension.js";
import { createSdkHarness, overflow, reply, toolCall } from "./sdk-harness.js";

test("native threshold prepares Notes and a fresh Handoff before one Rollover", async () => {
  const f = await createSdkHarness([contextManagement]);
  const note = toolCall("context_notes", {
    action: "write",
    name: "task",
    content: "Recent decisions",
  });
  note.usage = reply("", 199_700).usage;
  f.responses.push(
    reply("Existing work", 199_700),
    note,
    toolCall("context_rollover", { handoff: "Fresh continuation" }),
    reply("Continued"),
  );
  await f.session.prompt("Original task");
  expect(f.requests).toHaveLength(4);
  expect(JSON.stringify(f.requests[1]?.messages)).toContain("Prepare a Context Rollover");
  expect(JSON.stringify(f.requests[3]?.messages)).toContain("Fresh continuation");
  expect(f.manager.getBranch().filter((entry) => entry.type === "compaction")).toHaveLength(1);
  expect(f.providerRequests).toEqual([]);
  expect(f.extensionErrors).toEqual([]);
});

test("an unfinished refresh preserves History and does not nudge again", async () => {
  const f = await createSdkHarness([contextManagement]);
  f.responses.push(reply("Existing work", 199_700), reply("No Handoff", 199_700));
  await f.session.prompt("Original task");
  expect(f.requests).toHaveLength(2);
  expect(f.manager.getBranch().some((entry) => entry.type === "compaction")).toBe(false);
  expect(JSON.stringify(f.session.messages)).toContain("Original task");
  expect(f.session.agent.hasQueuedMessages()).toBe(false);
  f.responses.push(reply("Continue without a checkpoint", 199_700));
  await f.session.prompt("Keep working");
  expect(f.requests).toHaveLength(3);
  expect(f.session.agent.hasQueuedMessages()).toBe(false);
  expect(f.manager.getBranch().some((entry) => entry.type === "compaction")).toBe(false);
  expect(f.providerRequests).toEqual([]);
});

test("overflow during preparation cuts over without requesting another refresh", async () => {
  const f = await createSdkHarness([contextManagement]);
  f.responses.push(reply("Existing work", 199_700), overflow(), reply("Recovered from History"));
  await f.session.prompt("Original task");
  expect(f.requests).toHaveLength(3);
  expect(JSON.stringify(f.requests[1]?.messages)).toContain("Prepare a Context Rollover");
  expect(JSON.stringify(f.requests[2]?.messages)).not.toContain("Prepare a Context Rollover");
  expect(JSON.stringify(f.requests[2]?.messages)).toContain("saved Handoff may be stale");
  expect(f.manager.getBranch().filter((entry) => entry.type === "compaction")).toHaveLength(1);
  expect(f.providerRequests).toEqual([]);
});
