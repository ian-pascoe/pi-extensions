import { describe, expect, it } from "vite-plus/test";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { SessionManager, SettingsManager } from "@earendil-works/pi-coding-agent";
import { createSdkHarness, reply } from "../../pi-context-management/test/sdk-harness.js";
import advisor from "../src/index.js";

function lastStatus(manager: SessionManager) {
  return manager
    .getBranch()
    .findLast((entry) => entry.type === "custom" && entry.customType === "pi-advisor-status");
}

describe("Advisor commands through the native SDK", () => {
  it("writes the owning native file backend even when its directories differ from the SDK cwd", async () => {
    const { dir } = await createSdkHarness([]);
    await mkdir(join(dir, ".pi"));
    await writeFile(
      join(dir, "settings.json"),
      JSON.stringify({ theme: "light", otherExtension: { keep: true } }),
    );
    await writeFile(
      join(dir, ".pi", "settings.json"),
      JSON.stringify({ advisor: { allowedTools: ["lsp"] } }),
    );
    const native = SettingsManager.create(dir, dir);
    const { session } = await createSdkHarness([advisor], { settings: native });
    native.applyOverrides({ compaction: { enabled: false } });
    await session.prompt("/advisor on --global");
    await session.prompt('/advisor set prompt "Exact replacement" --project');
    // Scoped writes leave the effective runtime overrides alone.
    expect(native.getCompactionEnabled()).toBe(false);
    const restored = SettingsManager.create(dir, dir);
    const resumed = await createSdkHarness([advisor], { settings: restored });
    await resumed.session.prompt("/advisor status");
    expect(lastStatus(resumed.manager)).toMatchObject({
      data: {
        settings: { enabled: true, prompt: "Exact replacement", allowedTools: ["lsp"] },
        sources: { enabled: "global", prompt: "project", allowedTools: "project" },
      },
    });
    expect(restored.getGlobalSettings()).toMatchObject({
      theme: "light",
      otherExtension: { keep: true },
    });
  });

  it("replays selected-branch overrides through resume and fork, excluding abandoned settings", async () => {
    const { session, manager, responses, dir } = await createSdkHarness([advisor]);
    responses.push(reply("Recorded"));
    await session.prompt("Record the initial task");
    await session.prompt("/advisor set catchUpThreshold 17");
    const selected = manager.getLeafId();
    if (!selected) throw new Error("Missing selected branch");
    await session.prompt("/advisor set catchUpThreshold 42");
    await session.navigateTree(selected, { summarize: false });
    await session.prompt("/advisor status");
    const file = manager.getSessionFile();
    if (!file) throw new Error("Native session was not persisted");
    for (const restored of [SessionManager.open(file), SessionManager.forkFrom(file, dir, dir)]) {
      const resumed = await createSdkHarness([advisor], { manager: restored });
      await resumed.session.prompt("/advisor status");
      expect(lastStatus(restored)).toMatchObject({
        data: { settings: { catchUpThreshold: 17 }, sources: { catchUpThreshold: "session" } },
      });
      await resumed.session.prompt("/advisor inherit catchUpThreshold");
      expect(lastStatus(restored)).toMatchObject({
        data: { settings: { catchUpThreshold: 3 }, sources: { catchUpThreshold: "default" } },
      });
    }
  });

  it("ignores untrusted project settings and refuses project writes", async () => {
    const documents = {
      global: JSON.stringify({ advisor: { catchUpThreshold: 13 } }),
      project: "{broken",
    };
    const storage: Parameters<typeof SettingsManager.fromStorage>[0] = {
      withLock(scope, update) {
        const next = update(documents[scope]);
        if (next !== undefined) documents[scope] = next;
      },
    };
    const settings = SettingsManager.fromStorage(storage, { projectTrusted: false });
    const { session, manager } = await createSdkHarness([advisor], { settings });
    await session.prompt("/advisor status");
    expect(lastStatus(manager)).toMatchObject({
      data: {
        settings: { catchUpThreshold: 13 },
        sources: { catchUpThreshold: "global" },
        error: null,
      },
    });
    await session.prompt("/advisor on --project");
    expect(lastStatus(manager)).toMatchObject({
      data: { error: expect.stringContaining("trusted project") },
    });
    expect(documents.project).toBe("{broken");
  });

  it("keeps a private Advisor Session inert even when globally enabled", async () => {
    const manager = SessionManager.inMemory();
    manager.appendCustomEntry("pi-advisor-role", {
      role: "advisor",
      observedSessionId: "observed-root",
    });
    const document = { advisor: { enabled: true }, retry: { enabled: false } };
    const { session, requests } = await createSdkHarness([advisor], {
      manager,
      settings: SettingsManager.inMemory(document),
    });
    await session.prompt("/advisor on");
    expect(lastStatus(manager)).toMatchObject({ data: { state: "private" } });
    expect(
      manager
        .getBranch()
        .some((entry) => entry.type === "custom" && entry.customType === "pi-advisor-settings"),
    ).toBe(false);
    expect(requests).toEqual([]);
  });
});
