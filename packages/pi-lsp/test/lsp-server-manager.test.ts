import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, resolve } from "node:path";
import { afterEach, describe, expect, test } from "vite-plus/test";
import { LspInputError } from "../src/lsp-input-error.js";
import { LspServerClientError } from "../src/lsp-server-client.js";
import {
  routeLspServersForFile,
  type LspAncestorDirectory,
  type LspCapabilityRequirement,
  type LspManagedServerClient,
  LspServerManager,
  type LspServerRoutingDefinition,
  type LspServerStartInput,
} from "../src/lsp-server-manager.js";
import type { LspServerDefinition, ResolvedLspSettings } from "../src/pi-lsp-settings.js";
import { testTimeouts } from "./lsp-timeouts.js";

const temporaryDirectories: string[] = [];

afterEach(async () => {
  await Promise.all(
    temporaryDirectories
      .splice(0)
      .map((directory) => rm(directory, { force: true, recursive: true })),
  );
});

describe("LSP server file routing", () => {
  test("matches extensions/filenames in order, picks nearest root-marker glob, falls back to cwd, and enforces Activation Gate", () => {
    const definitions: readonly LspServerRoutingDefinition[] = [
      {
        serverId: "typescript",
        languages: [{ extensions: [".ts"], languageId: "typescript" }],
        rootMarkers: ["tsconfig*.json", "package.json"],
      },
      {
        serverId: "gated",
        languages: [{ extensions: [".ts"], languageId: "typescript" }],
        requireRootMarker: true,
        rootMarkers: ["deno.json"],
      },
      {
        serverId: "linting",
        languages: [{ fileNames: ["eslint.config.js"], languageId: "javascript" }],
      },
    ];
    const ancestors: readonly LspAncestorDirectory[] = [
      { entryNames: ["source.ts"], path: "/workspace/packages/app/src" },
      { entryNames: ["package.json"], path: "/workspace/packages/app" },
      { entryNames: ["tsconfig.base.json"], path: "/workspace" },
    ];

    expect(
      routeLspServersForFile(
        definitions,
        "@/workspace/packages/app/src/source.ts",
        "/cwd",
        ancestors,
      ),
    ).toEqual([
      {
        serverId: "typescript",
        language: { extensions: [".ts"], languageId: "typescript" },
        rootPath: "/workspace/packages/app",
      },
    ]);
    expect(
      routeLspServersForFile(definitions, "/workspace/eslint.config.js", "/cwd/sub/..", [
        { entryNames: [], path: "/workspace" },
      ]).map(({ serverId, rootPath }) => [serverId, rootPath]),
    ).toEqual([["linting", "/cwd"]]);
  });

  test("routes monorepo packages to workspaceRootMarkers while respecting Activation Gate and home-directory ceiling", () => {
    const workspaceServer: LspServerRoutingDefinition = {
      serverId: "typescript",
      languages: [{ extensions: [".ts"], languageId: "typescript" }],
      rootMarkers: ["package.json"],
      workspaceRootMarkers: ["pnpm-workspace.yaml", ".git"],
    };
    const ancestors: LspAncestorDirectory[] = [
      { entryNames: ["index.ts"], path: "/home/user/repo/packages/a/src" },
      { entryNames: ["package.json"], path: "/home/user/repo/packages/a" },
      { entryNames: ["a"], path: "/home/user/repo/packages" },
      { entryNames: ["package.json", "pnpm-workspace.yaml"], path: "/home/user/repo" },
      { entryNames: ["repo", ".git"], path: "/home/user" },
      { entryNames: ["user"], path: "/home" },
      { entryNames: ["home", ".git"], path: "/" },
    ];
    const route = (
      definition: LspServerRoutingDefinition,
      dirs: readonly LspAncestorDirectory[],
      cwd = "/home/user/repo/packages/a",
    ) =>
      routeLspServersForFile(
        [definition],
        `${dirs[0]?.path ?? ""}/index.ts`,
        cwd,
        dirs,
        "/home/user",
      ).map(({ rootPath }) => rootPath);

    expect(route(workspaceServer, ancestors)).toEqual(["/home/user/repo"]);
    // A workspace marker alone does not pass requireRootMarker.
    const workspaceOnly = ancestors.map((dir) => ({
      ...dir,
      entryNames: dir.entryNames.filter((name) => name !== "package.json"),
    }));
    expect(route({ ...workspaceServer, requireRootMarker: true }, workspaceOnly)).toEqual([]);
    // `.git` at `/home/user` or `/` is above scope when cwd is inside `/home/user/repo`.
    const outsideRepo = ancestors.map((dir) =>
      dir.path === "/home/user/repo" ? { ...dir, entryNames: ["package.json"] } : dir,
    );
    expect(route(workspaceServer, outsideRepo)).toEqual(["/home/user/repo/packages/a"]);
    expect(route(workspaceServer, outsideRepo, "/home/user")).toEqual(["/home/user"]);
  });
});

class RecordingLspClient implements LspManagedServerClient {
  readonly capabilities: { readonly hoverProvider: boolean };
  shutdownCount = 0;

  constructor(readonly supported = true) {
    this.capabilities = { hoverProvider: supported };
  }

  async shutdown(): Promise<void> {
    this.shutdownCount++;
  }
}

const anyCapability: LspCapabilityRequirement<RecordingLspClient> = {
  method: "test/any",
  isSupportedBy: () => true,
};
const hoverCapability: LspCapabilityRequirement<RecordingLspClient> = {
  method: "textDocument/hover",
  isSupportedBy: (client) => client.supported,
};

function createRecordingClientFactory(
  startBehavior: (
    input: LspServerStartInput,
    startIndex: number,
  ) => Promise<RecordingLspClient> = async () => new RecordingLspClient(),
) {
  const clients: RecordingLspClient[] = [];
  const inputs: LspServerStartInput[] = [];
  return {
    clients,
    inputs,
    start: async (input: LspServerStartInput) => {
      const startIndex = inputs.length;
      inputs.push(input);
      const client = await startBehavior(input, startIndex);
      clients.push(client);
      return client;
    },
  };
}

function serverDefinition(id: string): LspServerDefinition {
  return {
    args: ["--stdio"],
    command: `${id}-server`,
    environment: {},
    id,
    languages: [{ extensions: [".ts"], fileNames: [], languageId: "typescript" }],
    maxConcurrentDiagnostics: 2,
    requireRootMarker: false,
    rootMarkers: ["package.json"],
  };
}

function resolvedSettings(serverIds: readonly string[]): ResolvedLspSettings {
  return {
    enablement: new Map(),
    includeHintDiagnostics: false,
    servers: new Map(serverIds.map((serverId) => [serverId, serverDefinition(serverId)])),
    timeouts: testTimeouts(),
    warnings: [],
  };
}

async function createRoutedFileFixture(): Promise<{ cwd: string; filePath: string }> {
  const cwd = await mkdtemp(resolve(tmpdir(), "pi-lsp-manager-"));
  temporaryDirectories.push(cwd);
  const sourceDirectory = resolve(cwd, "packages/example/src");
  await mkdir(sourceDirectory, { recursive: true });
  await writeFile(resolve(cwd, "packages/example/package.json"), "{}\n");
  const filePath = resolve(sourceDirectory, "example.ts");
  await writeFile(filePath, "export const value = 1;\n");
  return { cwd, filePath };
}

describe("session-scoped LSP server manager", () => {
  test("stops only the selected root and relaunches lazily on the next request", async () => {
    const { cwd, filePath } = await createRoutedFileFixture();
    const otherRoot = resolve(cwd, "other");
    await mkdir(otherRoot);
    await writeFile(resolve(otherRoot, "package.json"), "{}");
    const factory = createRecordingClientFactory();
    const manager = new LspServerManager({
      cwd,
      settings: resolvedSettings(["typescript"]),
      startClient: factory.start,
    });
    await manager.getCapabilities("typescript", filePath);
    await manager.getCapabilities("typescript", resolve(otherRoot, "other.ts"));

    await manager.stopServer("typescript", resolve(cwd, "packages/example"));
    expect(factory.clients.map((client) => client.shutdownCount)).toEqual([1, 0]);
    expect((await manager.getCapabilities("typescript", filePath)).kind).toBe("success");
    expect(factory.clients).toHaveLength(3);
    await manager.shutdown();
  });

  test("disables every root, excludes automatic routing, and blocks explicit startup until enabled", async () => {
    const { cwd, filePath } = await createRoutedFileFixture();
    const factory = createRecordingClientFactory();
    const manager = new LspServerManager({
      cwd,
      settings: resolvedSettings(["typescript", "lint"]),
      startClient: factory.start,
    });
    await manager.getCapabilities("typescript", filePath);
    await manager.getCapabilities("typescript", resolve(cwd, "root.ts"));

    await manager.setEnablement(new Map(), new Map([["typescript", false]]));
    expect(factory.clients.map((client) => client.shutdownCount)).toEqual([1, 1]);
    const automatic = await manager.runRead(filePath, undefined, anyCapability, async () => "ok");
    expect(automatic.successes.map(({ serverId }) => serverId)).toEqual(["lint"]);
    await expect(manager.getCapabilities("typescript", filePath)).resolves.toMatchObject({
      kind: "failure",
      failure: { code: "server-disabled" },
    });

    await manager.setEnablement(new Map(), new Map([["typescript", true]]));
    expect((await manager.getCapabilities("typescript", filePath)).kind).toBe("success");
    await manager.shutdown();
  });

  test("ignores late failures from a stopped process after a fresh lazy startup", async () => {
    const { cwd, filePath } = await createRoutedFileFixture();
    const factory = createRecordingClientFactory();
    const manager = new LspServerManager({
      cwd,
      settings: resolvedSettings(["typescript"]),
      startClient: factory.start,
    });
    await manager.getCapabilities("typescript", filePath);
    await manager.stopServer("typescript", resolve(cwd, "packages/example"));
    await manager.getCapabilities("typescript", filePath);
    factory.inputs[0]?.onUnavailable(new Error("old process exited"));

    expect((await manager.getCapabilities("typescript", filePath)).kind).toBe("success");
    expect(manager.getStatus().servers[0]?.state).toBe("running");
    await manager.shutdown();
  });

  test("a disable during startup retires that process before a re-enabled request starts afresh", async () => {
    const { cwd, filePath } = await createRoutedFileFixture();
    const pendingStart = Promise.withResolvers<RecordingLspClient>();
    const factory = createRecordingClientFactory(async (_input, index) =>
      index === 0 ? pendingStart.promise : new RecordingLspClient(),
    );
    const manager = new LspServerManager({
      cwd,
      settings: resolvedSettings(["typescript"]),
      startClient: factory.start,
    });
    const firstRequest = manager.getCapabilities("typescript", filePath);
    await expect.poll(() => factory.inputs.length).toBe(1);

    const disabling = manager.setEnablement(new Map(), new Map([["typescript", false]]));
    await manager.setEnablement(new Map(), new Map([["typescript", true]]));
    const nextRequest = manager.getCapabilities("typescript", filePath);
    pendingStart.resolve(new RecordingLspClient());

    expect((await firstRequest).kind).toBe("failure");
    await disabling;
    expect((await nextRequest).kind).toBe("success");
    expect(factory.clients.map((client) => client.shutdownCount)).toEqual([1, 0]);
    await manager.shutdown();
  });

  test("deduplicates concurrent startup and keeps startup failure sticky until restart", async () => {
    const { cwd, filePath } = await createRoutedFileFixture();
    let failStartup = true;
    const gate = Promise.withResolvers<void>();
    const factory = createRecordingClientFactory(async () => {
      await gate.promise;
      if (failStartup) throw new Error("fixture startup failed");
      return new RecordingLspClient();
    });
    const manager = new LspServerManager({
      cwd,
      settings: resolvedSettings(["typescript"]),
      startClient: factory.start,
    });

    const first = manager.getCapabilities("typescript", filePath);
    const second = manager.getCapabilities("typescript", filePath);
    await expect.poll(() => factory.inputs.length).toBe(1);
    gate.resolve();
    expect((await first).kind).toBe("failure");
    expect((await second).kind).toBe("failure");
    expect((await manager.getCapabilities("typescript", filePath)).kind).toBe("failure");
    expect(factory.inputs).toHaveLength(1);
    expect(manager.getStatus().servers[0]?.state).toBe("unavailable");

    failStartup = false;
    expect((await manager.restartServer("typescript", filePath)).kind).toBe("success");
    expect(factory.inputs).toHaveLength(2);
    expect(manager.getStatus().servers[0]?.state).toBe("running");
    await manager.shutdown();
  });

  test("labels mutation failures, propagates input/cancel errors, and requires a single capable mutation server", async () => {
    const { cwd, filePath } = await createRoutedFileFixture();
    const factory = createRecordingClientFactory();
    const manager = new LspServerManager({
      cwd,
      settings: resolvedSettings(["first", "second"]),
      startClient: factory.start,
    });

    await expect(
      manager.runMutation(filePath, undefined, hoverCapability, async () => undefined),
    ).resolves.toMatchObject({ kind: "failure", failure: { code: "ambiguous-server" } });

    const timeout = new LspServerClientError("timeout", "first", "/tmp/a.stderr", "timed out");
    await expect(
      manager.runMutation(filePath, "first", anyCapability, async () => {
        throw timeout;
      }),
    ).resolves.toMatchObject({ kind: "failure", failure: { code: "request-timeout" } });

    await expect(
      manager.runMutation(filePath, "first", anyCapability, async () => {
        throw new LspInputError("bad line");
      }),
    ).rejects.toBeInstanceOf(LspInputError);

    const cancelled = new LspServerClientError("cancelled", "first", "/tmp/a.stderr", "cancelled");
    await expect(
      manager.runRead(filePath, "first", anyCapability, async () => {
        throw cancelled;
      }),
    ).rejects.toBe(cancelled);
    await manager.shutdown();
  });
});

describe("workspace root and unloaded-package discovery", () => {
  test("finds other roots and unloaded packages, skipping node_modules and nested workspaces", async () => {
    const cwd = await mkdtemp(resolve(tmpdir(), "pi-lsp-manager-monorepo-"));
    temporaryDirectories.push(cwd);
    await writeFile(resolve(cwd, "pnpm-workspace.yaml"), "packages:\n  - packages/*\n");
    await writeFile(resolve(cwd, "package.json"), "{}\n");
    for (const dir of [
      "packages/a/src",
      "packages/b/src",
      "node_modules/dep",
      "vendor/tool/packages/x",
    ]) {
      await mkdir(resolve(cwd, dir), { recursive: true });
      await writeFile(resolve(cwd, dir.replace(/\/src$/u, ""), "package.json"), "{}\n");
    }
    await writeFile(resolve(cwd, "vendor/tool/pnpm-workspace.yaml"), "packages: []\n");
    const filePath = resolve(cwd, "packages/a/src/index.ts");
    await writeFile(filePath, "export {};\n");
    const synchronized: string[] = [];
    const manager = new LspServerManager({
      cwd,
      homeDirectory: dirname(cwd),
      settings: {
        ...resolvedSettings([]),
        servers: new Map([
          [
            "typescript",
            { ...serverDefinition("typescript"), workspaceRootMarkers: ["pnpm-workspace.yaml"] },
          ],
        ]),
      },
      startClient: createRecordingClientFactory().start,
    });
    const loaded = { queriedFilePath: filePath, synchronizedFilePaths: () => synchronized };

    expect(await manager.findWorkspaceScope("typescript", cwd, loaded)).toEqual({
      otherRoots: {
        rootPaths: [resolve(cwd, "vendor/tool")],
        count: 1,
        capped: false,
        unchecked: false,
      },
      unloadedPackages: { packageRoots: [resolve(cwd, "packages/b")], hasMore: false },
    });
    await manager.getCapabilities("typescript", filePath);
    synchronized.push(resolve(cwd, "packages/b/src/index.ts"));
    expect((await manager.findWorkspaceScope("typescript", cwd, loaded)).unloadedPackages).toEqual({
      packageRoots: [],
      hasMore: false,
    });
    await manager.shutdown();
  });

  test("walks a workspace root under .worktrees and marks truncated walks as unchecked", async () => {
    const repo = await mkdtemp(resolve(tmpdir(), "pi-lsp-manager-skipped-"));
    temporaryDirectories.push(repo);
    await mkdir(resolve(repo, ".git"));
    await writeFile(resolve(repo, "package.json"), "{}\n");
    const workspaceRoot = resolve(repo, ".worktrees/x");
    await mkdir(resolve(workspaceRoot, "packages/b"), { recursive: true });
    await writeFile(resolve(workspaceRoot, ".git"), "gitdir: elsewhere\n");
    await writeFile(resolve(workspaceRoot, "package.json"), "{}\n");
    await writeFile(resolve(workspaceRoot, "packages/b/package.json"), "{}\n");
    const scope = (rootDiscoveryDirectoryLimit: number) =>
      new LspServerManager({
        cwd: workspaceRoot,
        homeDirectory: dirname(repo),
        settings: {
          ...resolvedSettings([]),
          servers: new Map([
            ["typescript", { ...serverDefinition("typescript"), workspaceRootMarkers: [".git"] }],
          ]),
        },
        startClient: createRecordingClientFactory().start,
        rootDiscoveryDirectoryLimit,
      }).findWorkspaceScope("typescript", workspaceRoot, {
        queriedFilePath: resolve(workspaceRoot, "index.ts"),
        synchronizedFilePaths: () => [],
      });

    expect(await scope(100)).toEqual({
      otherRoots: { rootPaths: [repo], count: 1, capped: false, unchecked: false },
      unloadedPackages: { packageRoots: [resolve(workspaceRoot, "packages/b")], hasMore: false },
    });
    expect(await scope(1)).toEqual({
      otherRoots: { rootPaths: [], count: 0, capped: false, unchecked: true },
      unloadedPackages: { packageRoots: [], hasMore: true },
    });
  });
});
