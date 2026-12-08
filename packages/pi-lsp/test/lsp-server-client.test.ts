import { readFile, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, test } from "vite-plus/test";
import {
  LspServerClient,
  LspServerClientError,
  type LspServerClientOptions,
} from "../src/lsp-server-client.js";
import { testTimeouts } from "./lsp-timeouts.js";

const fixturePath = resolve(import.meta.dirname, "fixtures/fake-lsp-server.mjs");
const temporaryDirectories: string[] = [];
const clients: LspServerClient[] = [];

interface FakeServerState {
  readonly initializationOptions: unknown;
  readonly textDocumentCapabilities: { readonly foldingRange: unknown } | null;
  readonly settingsNotifications: readonly unknown[];
  readonly opened: readonly {
    readonly uri: string;
    readonly version: number;
    readonly text: string;
  }[];
  readonly changed: readonly unknown[];
  readonly saved: readonly unknown[];
  readonly closed: readonly unknown[];
  readonly cancellations: number;
  readonly diagnosticRequests: number;
  readonly peakDiagnosticsInFlight: number;
  readonly configuration: readonly unknown[];
  readonly workspaceFolders: readonly { readonly name: string; readonly uri: string }[];
  readonly progressCreated: boolean;
  readonly diagnosticsRefreshed: boolean;
  readonly applyEdit: { readonly applied: boolean; readonly failureReason: string };
}

async function startFakeServer(
  directory: string,
  options: {
    readonly environment?: NodeJS.ProcessEnv;
    readonly onUnavailable?: LspServerClientOptions["onUnavailable"];
    readonly onWorkspaceEdit?: LspServerClientOptions["onWorkspaceEdit"];
    readonly diagnosticsMs?: number;
    readonly maxConcurrentDiagnostics?: number;
    readonly requestMs?: number;
  } = {},
): Promise<LspServerClient> {
  const client = await LspServerClient.start({
    serverId: "fake",
    rootPath: directory,
    command: process.execPath,
    args: [fixturePath],
    environment: { ...process.env, ...options.environment },
    initializationOptions: { fakeInitialization: true },
    maxConcurrentDiagnostics: options.maxConcurrentDiagnostics ?? 2,
    settings: { typescript: { preferences: { quoteStyle: "single" } } },
    stderrPath: resolve(directory, "fake.stderr.log"),
    timeouts: testTimeouts({
      initializeMs: 5_000,
      requestMs: options.requestMs ?? 1_000,
      workspaceRequestMs: 2_000,
      diagnosticsMs: options.diagnosticsMs ?? 500,
      shutdownMs: 1_000,
    }),
    onUnavailable: options.onUnavailable ?? (() => {}),
    onWorkspaceEdit:
      options.onWorkspaceEdit ??
      (async () => {
        throw new Error("Fake LSP test: no workspace edit preview handler");
      }),
  });
  clients.push(client);
  return client;
}

async function createTemporaryDirectory(): Promise<string> {
  const directory = await mkdtemp(resolve(tmpdir(), "pi-lsp-client-"));
  temporaryDirectories.push(directory);
  return directory;
}

async function waitForStderrTail(filePath: string): Promise<Buffer> {
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    const contents = await readFile(filePath);
    if (contents.subarray(-3).toString() === "END") return contents;
    await new Promise((resolveWait) => setTimeout(resolveWait, 10));
  }
  throw new Error("Fake LSP test: stderr tail was not flushed");
}

function isProcessAlive(processId: number): boolean {
  try {
    process.kill(processId, 0);
    return true;
  } catch {
    return false;
  }
}

afterEach(async () => {
  await Promise.all(clients.splice(0).map((client) => client.shutdown()));
  await Promise.all(
    temporaryDirectories
      .splice(0)
      .map((directory) => rm(directory, { force: true, recursive: true })),
  );
});

describe("LspServerClient", () => {
  test("handles required server requests, dynamic capabilities, settings, and preview rejection", async () => {
    const directory = await createTemporaryDirectory();
    const previews: unknown[] = [];
    const client = await startFakeServer(directory, {
      onWorkspaceEdit: async (edit) => {
        previews.push(edit);
        return "preview-1";
      },
    });

    const state = await client.request<FakeServerState>("fake/state", {});
    expect(client.serverInfo).toEqual({ name: "pi-lsp-fake", version: "1.0.0" });
    expect(client.positionEncoding).toBe("utf-8");
    expect(client.hasCapability("textDocument/hover")).toBe(true);
    expect(client.hasCapability("textDocument/foldingRange")).toBe(true);
    expect(state.initializationOptions).toEqual({ fakeInitialization: true });
    expect(state.settingsNotifications).toEqual([
      { typescript: { preferences: { quoteStyle: "single" } } },
    ]);
    expect(state.configuration).toEqual([
      { quoteStyle: "single" },
      { typescript: { preferences: { quoteStyle: "single" } } },
    ]);
    expect(state.workspaceFolders).toEqual([
      { name: "fake", uri: expect.stringMatching(/^file:/) },
    ]);
    expect(state.progressCreated).toBe(true);
    expect(state.diagnosticsRefreshed).toBe(true);
    expect(state.applyEdit).toEqual({
      applied: false,
      failureReason: "Pi LSP: workspace edit captured as preview preview-1",
    });
    expect(previews).toHaveLength(1);
  });

  test("preserves BOM text, syncs/saves incrementally, evicts LRU documents, and rejects invalid UTF-8", async () => {
    const directory = await createTemporaryDirectory();
    const client = await startFakeServer(directory, {
      environment: { FAKE_DIAGNOSTICS: "empty", FAKE_PUSH: "none" },
    });
    const paths = Array.from({ length: 101 }, (_, index) => resolve(directory, `${index}.ts`));
    await Promise.all(
      paths.map((filePath, index) => writeFile(filePath, `export const v${index} = ${index};\n`)),
    );
    for (const filePath of paths) await client.synchronizeDocument(filePath, "typescript");
    expect(client.synchronizedDocumentPaths()).toEqual(paths.slice(1));

    const bomPath = paths.at(-1);
    if (bomPath === undefined) throw new Error("Fake LSP test: missing BOM path");
    await writeFile(
      bomPath,
      Buffer.concat([
        Buffer.from([0xef, 0xbb, 0xbf]),
        Buffer.from("export const changed = true;\n"),
      ]),
    );
    const synchronized = await client.synchronizeDocument(bomPath, "typescript");
    expect(synchronized.text.startsWith("\uFEFF")).toBe(true);

    expect(await client.documentDiagnostics(bomPath, "typescript")).toEqual({
      status: "fresh",
      source: "document_pull",
      diagnostics: [],
    });
    expect(await client.workspaceDiagnostics()).toMatchObject({
      status: "fresh",
      source: "workspace_pull",
    });

    const state = await client.request<FakeServerState>("fake/state", {});
    expect(state.opened).toHaveLength(101);
    expect(state.closed).toHaveLength(1);
    expect(state.changed).toHaveLength(1);
    expect(state.saved).toHaveLength(1);

    const invalidPath = resolve(directory, "invalid.ts");
    await writeFile(invalidPath, Buffer.from([0xc3, 0x28]));
    await expect(client.synchronizeDocument(invalidPath, "typescript")).rejects.toMatchObject({
      kind: "invalid_utf8",
    });
  });

  test("synchronizes concurrent requests for one document exactly once", async () => {
    const directory = await createTemporaryDirectory();
    const filePath = resolve(directory, "concurrent.ts");
    await writeFile(filePath, "export const value = 42;\n");
    const client = await startFakeServer(directory);

    const documents = await Promise.all([
      client.synchronizeDocument(filePath, "typescript"),
      client.synchronizeDocument(filePath, "typescript"),
      client.synchronizeDocument(filePath, "typescript"),
    ]);
    const state = await client.request<FakeServerState>("fake/state", {});

    expect(documents.map(({ version }) => version)).toEqual([1, 1, 1]);
    expect(state.opened).toHaveLength(1);
    expect(state.changed).toHaveLength(0);
  });

  test("bridges AbortSignal cancellation and keeps the latest 1 MB of stderr", async () => {
    const directory = await createTemporaryDirectory();
    const client = await startFakeServer(directory, {
      environment: { FAKE_STDERR_BYTES: String(1024 * 1024 + 100) },
    });
    await client.request<FakeServerState>("fake/state", {});

    const controller = new AbortController();
    const delayed = client.request("fake/delay", {}, controller.signal);
    setTimeout(() => controller.abort(), 20);
    await expect(delayed).rejects.toMatchObject({ kind: "cancelled" });
    const state = await client.request<FakeServerState>("fake/state", {});
    expect(state.cancellations).toBe(1);

    const stderr = await waitForStderrTail(client.stderrPath);
    expect(stderr.length).toBe(1024 * 1024);
    expect(stderr.subarray(-3).toString()).toBe("END");
  });

  test("reports diagnostics timeouts and remembers push-only silence until changed or published", async () => {
    const directory = await createTemporaryDirectory();
    const filePath = resolve(directory, "clean.md");
    await writeFile(filePath, "# clean\n");
    const client = await startFakeServer(directory, {
      diagnosticsMs: 100,
      environment: { FAKE_NO_PULL: "1", FAKE_PUSH: "none", FAKE_DIAGNOSTICS: "one" },
    });

    const document = await client.synchronizeDocument(filePath, "markdown");
    await expect(client.documentDiagnostics(filePath, "markdown")).resolves.toMatchObject({
      status: "timeout",
      pushOnly: true,
      remembered: false,
    });
    expect(client.reportsDocumentDiagnostics).toBe(false);
    await expect(client.documentDiagnostics(filePath, "markdown")).resolves.toMatchObject({
      status: "timeout",
      pushOnly: true,
      remembered: true,
    });

    await client.request("fake/publishDiagnostics", { uri: document.uri, version: 1 });
    await expect(client.documentDiagnostics(filePath, "markdown")).resolves.toMatchObject({
      status: "fresh",
    });
    expect(client.reportsDocumentDiagnostics).toBe(true);
  });

  test("resyncs out-of-band changed modules and closes deleted modules before answering for an importer", async () => {
    const directory = await createTemporaryDirectory();
    const modulePath = resolve(directory, "module.ts");
    const importerPath = resolve(directory, "importer.ts");
    await writeFile(modulePath, "export const value = 1;\n");
    await writeFile(importerPath, "import { value } from './module';\n");
    const client = await startFakeServer(directory, {
      diagnosticsMs: 100,
      environment: { FAKE_DIAGNOSTICS: "one", FAKE_NO_PULL: "1" },
    });
    await client.documentDiagnostics(modulePath, "typescript");
    await client.documentDiagnostics(importerPath, "typescript");

    await writeFile(modulePath, "export const renamed = 1;\n");
    const afterModify = await client.documentDiagnostics(importerPath, "typescript");
    expect(afterModify.status).toBe("fresh");
    let state = await client.request<FakeServerState>("fake/state", {});
    expect(state.changed).toMatchObject([
      { contentChanges: [{ text: "export const renamed = 1;\n" }] },
    ]);

    await rm(modulePath);
    const afterDelete = await client.documentDiagnostics(importerPath, "typescript");
    expect(afterDelete.status).toBe("fresh");
    state = await client.request<FakeServerState>("fake/state", {});
    expect(state.closed).toEqual([{ uri: pathToFileURL(modulePath).href }]);
  });

  test("ignores stale versioned pushes and closed documents in diagnostics", async () => {
    const directory = await createTemporaryDirectory();
    const freshPath = resolve(directory, "fresh.ts");
    await writeFile(freshPath, "export const value = true;\n");
    const freshClient = await startFakeServer(directory, {
      environment: { FAKE_DIAGNOSTICS: "one", FAKE_NO_PULL: "1", FAKE_STALE_PUSH: "1" },
    });
    const fresh = await freshClient.documentDiagnostics(freshPath, "typescript");
    expect(fresh.status).toBe("fresh");
    expect(fresh.diagnostics.map(({ message }) => message)).toEqual(["fresh diagnostic"]);

    const closedClient = await startFakeServer(directory, {
      environment: { FAKE_NO_PULL: "1", FAKE_PUSH: "none" },
    });
    const document = await closedClient.synchronizeDocument(freshPath, "typescript");
    await closedClient.closeDocument(freshPath);
    await closedClient.request("fake/publishDiagnostics", { uri: document.uri });
    await expect(closedClient.workspaceDiagnostics()).resolves.toMatchObject({
      status: "fresh",
      source: "push_cache",
      diagnosticsByUri: new Map(),
    });
  });

  test("caps concurrent diagnostics pulls and drains queued requests on abort", async () => {
    const directory = await createTemporaryDirectory();
    const filePaths = Array.from({ length: 4 }, (_, index) =>
      resolve(directory, `file-${index}.ts`),
    );
    await Promise.all(filePaths.map((filePath) => writeFile(filePath, "export const a = 1;\n")));
    const client = await startFakeServer(directory, {
      maxConcurrentDiagnostics: 1,
      diagnosticsMs: 400,
      environment: { FAKE_DIAGNOSTICS: "one", FAKE_PUSH: "none", FAKE_DIAGNOSTIC_LATENCY_MS: "80" },
    });

    const results = await Promise.all([
      client.documentDiagnostics(filePaths[0] ?? "", "typescript"),
      client.workspaceDiagnostics(),
      client.documentDiagnostics(filePaths[1] ?? "", "typescript"),
    ]);
    expect(results.map(({ status }) => status)).toEqual(["fresh", "fresh", "fresh"]);
    let state = await client.request<FakeServerState>("fake/state", {});
    expect(state.peakDiagnosticsInFlight).toBe(1);

    const beforeAbort = state.diagnosticRequests;
    const controller = new AbortController();
    const cancellations = filePaths.map((filePath) =>
      expect(
        client.documentDiagnostics(filePath, "typescript", controller.signal),
      ).rejects.toMatchObject({ kind: "cancelled" }),
    );
    await expect
      .poll(
        async () => (await client.request<FakeServerState>("fake/state", {})).diagnosticRequests,
      )
      .toBe(beforeAbort + 1);
    controller.abort();
    await Promise.all(cancellations);
    await new Promise((resolveWait) => setTimeout(resolveWait, 200));
    state = await client.request<FakeServerState>("fake/state", {});
    expect(state.diagnosticRequests).toBe(beforeAbort + 1);
  });

  test("notifies the owner once after SIGKILL and reaps a process whose stdout closed", async () => {
    const directory = await createTemporaryDirectory();
    const killFailures: LspServerClientError[] = [];
    const killed = await startFakeServer(directory, {
      onUnavailable: (error) => killFailures.push(error),
    });
    const killedPid = killed.processId;
    if (killedPid === undefined) throw new Error("Fake LSP test: missing process ID");
    process.kill(killedPid, "SIGKILL");
    await expect.poll(() => killFailures.length, { timeout: 2_000 }).toBe(1);
    await expect(killed.request("fake/state", {})).rejects.toBe(killFailures[0]);

    const closeFailures: LspServerClientError[] = [];
    const closed = await startFakeServer(directory, {
      environment: { FAKE_CLOSE_STDOUT: "1" },
      onUnavailable: (error) => closeFailures.push(error),
    });
    await expect.poll(() => closeFailures.length, { timeout: 2_000 }).toBe(1);
    const closedPid = closed.processId;
    if (closedPid === undefined) throw new Error("Fake LSP test: missing process ID");
    await expect(closed.shutdown()).resolves.toBeUndefined();
    await expect.poll(() => isProcessAlive(closedPid), { timeout: 2_000 }).toBe(false);
  });
});
