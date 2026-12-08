import { SettingsManager } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { describe, expect, it } from "vite-plus/test";
import { defineLayeredSettings, resolveLayeredOptions } from "../src/layered-settings.js";

const schema = Type.Object(
  {
    enabled: Type.Optional(Type.Boolean()),
    limit: Type.Optional(Type.Integer({ minimum: 1 })),
    tools: Type.Optional(Type.Record(Type.String(), Type.Boolean())),
  },
  { additionalProperties: false },
);
interface Options {
  enabled?: boolean;
  limit?: number;
  tools?: Record<string, boolean>;
}
interface Config {
  enabled: boolean;
  limit: number;
  tools: Record<string, boolean>;
}
const defaults: Config = { enabled: false, limit: 3, tools: { read: true } };
const sessionEntryType = "test-settings";
const merge = {
  tools: (current: Config["tools"], next: Config["tools"]) => ({ ...current, ...next }),
};
const define = () =>
  defineLayeredSettings({
    namespace: "demo",
    label: "Demo",
    schema,
    defaults,
    merge,
    sessionEntryType,
  });

function storageHarness(global = "{}", project = "{}", trusted = true) {
  const documents = { global, project };
  const storage: Parameters<typeof SettingsManager.fromStorage>[0] = {
    withLock(scope, update) {
      const next = update(documents[scope]);
      if (next !== undefined) documents[scope] = next;
    },
  };
  return { documents, manager: SettingsManager.fromStorage(storage, { projectTrusted: trusted }) };
}

const branch = (...entries: unknown[]) => ({
  getBranch: () =>
    entries.map((data, index) => ({
      type: "custom" as const,
      customType: sessionEntryType,
      id: String(index),
      parentId: null,
      timestamp: "",
      data,
    })),
});

describe("layered settings", () => {
  it("resolves default < global < project < session, merges record keys, and treats undefined as inherit", () => {
    const { manager } = storageHarness(
      JSON.stringify({ demo: { enabled: true, limit: 5, tools: { read: false, write: true } } }),
      JSON.stringify({ demo: { limit: 7, tools: { write: false, bash: true } } }),
    );
    const resolved = define().readSettings({
      settingsManager: manager,
      sessionManager: branch(
        { version: 1, overrides: { limit: 2 } },
        { version: 1, overrides: { enabled: false, tools: { grep: true } } },
      ),
    });
    expect(resolved.settings).toEqual({
      enabled: false,
      limit: 7,
      tools: { read: false, write: false, bash: true, grep: true },
    });
    expect(resolved.sources).toEqual({ enabled: "session", limit: "project", tools: "session" });

    const calls: unknown[] = [];
    type Authored = { [Key in keyof Options]?: Options[Key] | undefined };
    const folded = resolveLayeredOptions<Authored, Config>({
      defaults,
      optionKeys: ["enabled", "limit", "tools"],
      layers: [
        ["global", { limit: 8, tools: { a: true } }],
        ["project", { limit: undefined, tools: undefined }],
      ],
      merge: {
        tools: (current, next, source) => {
          calls.push([source, next]);
          return { ...current, ...next };
        },
      },
    });
    expect(calls).toEqual([["global", { a: true }]]);
    expect(folded.settings.limit).toBe(8);
    expect(folded.sources.limit).toBe("global");
  });

  it("ignores untrusted project settings on read and refuses untrusted project writes", async () => {
    const { manager } = storageHarness(
      JSON.stringify({ demo: { limit: 5 } }),
      JSON.stringify({ demo: { limit: 9, bogus: 1 } }),
      false,
    );
    const settings = define();
    const resolved = settings.readSettings({
      settingsManager: manager,
      sessionManager: branch(),
    });
    expect(resolved.settings.limit).toBe(5);
    expect(resolved.sources.limit).toBe("global");
    await expect(
      settings.writeSettings(
        manager,
        "project",
        { action: "set", key: "limit", patch: { limit: 2 } },
        () => true,
      ),
    ).rejects.toThrow("Demo project settings require a trusted project");
  });

  it("rejects malformed session snapshots and per-scope schema errors", () => {
    const { manager } = storageHarness(JSON.stringify({ demo: { limit: 0 } }));
    const settings = define();
    expect(() =>
      settings.readSettings({ settingsManager: manager, sessionManager: branch() }),
    ).toThrow("Invalid global Demo settings/limit");
    expect(() => settings.readOverrides(branch({ version: 2, overrides: {} }))).toThrow(
      "Invalid Demo session settings",
    );
  });

  it("writes through the lock preserving siblings, strips BOM, and removes empty namespaces on inherit", async () => {
    const { documents, manager } = storageHarness(`\uFEFF${JSON.stringify({ theme: "dark" })}`);
    const settings = define();
    await settings.writeSettings(
      manager,
      "global",
      { action: "set", key: "limit", patch: { limit: 4 } },
      () => true,
    );
    expect(JSON.parse(documents.global)).toEqual({ theme: "dark", demo: { limit: 4 } });

    await settings.writeSettings(
      manager,
      "global",
      { action: "inherit", key: "limit" },
      () => true,
    );
    expect(JSON.parse(documents.global)).toEqual({ theme: "dark" });
  });

  it("refuses invalid documents, invalid values, or stale callers without writing", async () => {
    const settings = define();
    const set = { action: "set", key: "limit", patch: { limit: 2 } } as const;
    for (const document of ["[]", '{"demo":null}']) {
      const { documents, manager } = storageHarness(document);
      await expect(settings.writeSettings(manager, "global", set, () => true)).rejects.toThrow(
        "Invalid global settings document; refusing to overwrite it",
      );
      expect(documents.global).toBe(document);
    }
    const invalid = storageHarness();
    await expect(
      settings.writeSettings(
        invalid.manager,
        "global",
        { action: "set", key: "limit", patch: { limit: 0 } },
        () => true,
      ),
    ).rejects.toThrow("Invalid global Demo settings/limit");
    await expect(
      settings.writeSettings(invalid.manager, "global", set, () => false),
    ).resolves.toBeUndefined();
    expect(invalid.documents.global).toBe("{}");
  });
});
