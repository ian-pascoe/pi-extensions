import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import type { AgentToolResult, ExtensionToolContext } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { Value } from "typebox/value";
import { afterEach, describe, expect, test, vi, type MockInstance } from "vite-plus/test";
import {
  type Diagnostic,
  PositionEncodingKind,
  type ServerCapabilities,
  type WorkspaceEdit,
} from "vscode-languageserver-protocol/node";
import type {
  LspDocumentDiagnosticResult,
  LspSynchronizedDocument,
  LspWorkspaceDiagnosticResult,
} from "../src/lsp-server-client.js";
import { LspServerManager } from "../src/lsp-server-manager.js";
import { createLspSessionFiles, type LspSessionFiles } from "../src/lsp-session-files.js";
import {
  LspCodeActionsOutputSchema,
  LspReadOutputSchema,
  type LspToolParameters,
  type LspToolResultDetails,
} from "../src/lsp-tool-contract.js";
import {
  createLspApplyToolDefinition,
  createLspToolDefinition,
  type LspToolDependencies,
  type LspToolServerClient,
} from "../src/lsp-tool.js";
import {
  LspWorkspaceEditStore,
  nodeLspWorkspaceEditFileOperations,
  type LspWorkspaceEditFileOperations,
} from "../src/lsp-workspace-edit.js";
import type { ResolvedLspSettings } from "../src/pi-lsp-settings.js";
import { LSP_WARM_UP_LIMITS, type LspWarmUpLimits } from "../src/lsp-workspace-warm-up.js";
import { testTimeouts } from "./lsp-timeouts.js";

const temporaryDirectories: string[] = [];

class RecordingLspClient implements LspToolServerClient {
  readonly capabilities: ServerCapabilities = {};
  readonly positionEncoding = PositionEncodingKind.UTF16;
  readonly requests: string[] = [];
  readonly parametersByMethod = new Map<string, unknown[]>();
  responseByMethod = new Map<string, unknown>();
  // oxlint-disable-next-line anti-slop/no-unknown-parameters, anti-slop/no-unknown-returns -- Responders simulate servers over opaque protocol payloads.
  responderByMethod = new Map<string, (parameters: unknown) => unknown>();
  currentDiagnostics: Diagnostic[] = [];
  documentDiagnosticsResult: LspDocumentDiagnosticResult = {
    status: "fresh",
    source: "push",
    diagnostics: [],
  };
  workspaceDiagnosticsFailure: Error | undefined;
  workspaceDiagnosticsResult: LspWorkspaceDiagnosticResult = {
    status: "fresh",
    source: "push_cache",
    diagnosticsByUri: new Map(),
  };
  failureByMethod = new Map<string, Error>();
  readonly unsupportedMethods = new Set<string>();
  readonly synchronizedPaths = new Set<string>();
  shutdownCount = 0;

  hasCapability(method: string): boolean {
    return !this.unsupportedMethods.has(method);
  }

  async synchronizeDocument(
    filePath: string,
    _languageId: string,
  ): Promise<LspSynchronizedDocument> {
    const text = await readFile(filePath, "utf8");
    this.synchronizedPaths.add(resolve(filePath));
    return { uri: pathToFileURL(filePath).href, version: 1, text };
  }

  synchronizedDocumentPaths(): readonly string[] {
    return [...this.synchronizedPaths];
  }

  async request(
    method: string,
    // oxlint-disable-next-line anti-slop/no-unknown-parameters -- Recording transport accepts opaque protocol payloads.
    parameters: unknown,
    // oxlint-disable-next-line anti-slop/no-unknown-returns -- Fixture responses remain unparsed until the dispatch boundary.
  ): Promise<unknown> {
    this.requests.push(method);
    this.parametersByMethod.set(method, [
      ...(this.parametersByMethod.get(method) ?? []),
      parameters,
    ]);
    const failure = this.failureByMethod.get(method);
    if (failure !== undefined) throw failure;
    const responder = this.responderByMethod.get(method);
    if (responder !== undefined) return responder(parameters);
    return this.responseByMethod.get(method) ?? [];
  }

  async currentDocumentDiagnostics(): Promise<readonly Diagnostic[]> {
    return this.currentDiagnostics;
  }

  async documentDiagnostics(): Promise<LspDocumentDiagnosticResult> {
    this.requests.push("textDocument/diagnostic");
    return this.documentDiagnosticsResult;
  }

  async workspaceDiagnostics(): Promise<LspWorkspaceDiagnosticResult> {
    this.requests.push("workspace/diagnostic");
    if (this.workspaceDiagnosticsFailure !== undefined) throw this.workspaceDiagnosticsFailure;
    return this.workspaceDiagnosticsResult;
  }

  async shutdown(): Promise<void> {
    this.shutdownCount++;
  }
}

interface LspToolFixture {
  readonly client: RecordingLspClient;
  readonly context: ExtensionToolContext;
  readonly dependencies: LspToolDependencies;
  readonly filePath: string;
  readonly sessionFiles: LspSessionFiles;
  close(): Promise<void>;
}

function resolvedSettings(
  serverIds: readonly string[],
  rootMarkers: readonly string[] = [],
): ResolvedLspSettings {
  return {
    enablement: new Map(),
    includeHintDiagnostics: false,
    warnings: [],
    timeouts: testTimeouts({
      diagnosticsMs: 100,
      initializeMs: 100,
      requestMs: 100,
      shutdownMs: 100,
      workspaceRequestMs: 100,
    }),
    servers: new Map(
      serverIds.map((id) => [
        id,
        {
          id,
          command: "fake",
          args: [],
          environment: {},
          languages: [{ extensions: [".ts"], fileNames: [], languageId: "typescript" }],
          maxConcurrentDiagnostics: 2,
          requireRootMarker: false,
          rootMarkers: [...rootMarkers],
        },
      ]),
    ),
  };
}

async function createToolFixture(
  serverIds: readonly string[] = ["typescript"],
): Promise<LspToolFixture> {
  const cwd = await mkdtemp(resolve(tmpdir(), "pi-lsp-tool-"));
  temporaryDirectories.push(cwd);
  const filePath = resolve(cwd, "source.ts");
  await writeFile(filePath, "const emoji = '😀';\n");
  const client = new RecordingLspClient();
  const sessionFiles = await createLspSessionFiles(cwd);
  const manager = new LspServerManager<LspToolServerClient>({
    cwd,
    settings: resolvedSettings(serverIds),
    startClient: async () => client,
  });
  const dependencies: LspToolDependencies = {
    manager,
    workspaceEdits: new LspWorkspaceEditStore(),
    sessionFiles,
  };
  // SAFETY: Tool execution only reads cwd from ExtensionContext.
  const context = { cwd } as ExtensionToolContext;
  return {
    client,
    context,
    dependencies,
    filePath,
    sessionFiles,
    close: async () => {
      await manager.shutdown();
      await sessionFiles.close();
    },
  };
}

async function executeTool(
  fixture: LspToolFixture,
  call: LspToolParameters,
  dependencies: LspToolDependencies = fixture.dependencies,
): Promise<AgentToolResult<LspToolResultDetails>> {
  if (call.operation === "apply") {
    const { operation: _operation, ...applyInput } = call;
    return createLspApplyToolDefinition(() => dependencies).execute(
      "tool-call",
      applyInput,
      undefined,
      undefined,
      fixture.context,
    );
  }
  const { operation, ...input } = call;
  return createLspToolDefinition(operation, () => dependencies).execute(
    "tool-call",
    input,
    undefined,
    undefined,
    fixture.context,
  );
}

function prepareApply(
  fixture: LspToolFixture,
  // oxlint-disable-next-line anti-slop/no-unknown-parameters -- Preparation receives raw model arguments.
  argumentsValue: unknown,
  dependencies: LspToolDependencies = fixture.dependencies,
) {
  const prepared = createLspApplyToolDefinition(() => dependencies).prepareArguments?.(
    argumentsValue,
  );
  if (prepared === undefined) throw new Error("Expected apply argument preparation");
  return prepared;
}

function resultText(result: AgentToolResult<LspToolResultDetails>): string {
  return result.content[0]?.type === "text" ? result.content[0].text : "";
}

function range() {
  return { start: { line: 1, character: 1 }, end: { line: 1, character: 1 } };
}

function insertion(uri: string): WorkspaceEdit {
  return {
    changes: {
      [uri]: [
        {
          range: { start: { line: 0, character: 0 }, end: { line: 0, character: 0 } },
          newText: "// edit\n",
        },
      ],
    },
  };
}

async function createdPreviewIds(
  createPreview: MockInstance<LspWorkspaceEditStore["createPreview"]>,
): Promise<string[]> {
  const settled = await Promise.allSettled(
    createPreview.mock.results.flatMap((entry) => (entry.type === "return" ? [entry.value] : [])),
  );
  return settled.flatMap((entry) => (entry.status === "fulfilled" ? [entry.value.preview_id] : []));
}

afterEach(async () => {
  await Promise.all(
    temporaryDirectories
      .splice(0)
      .map((directory) => rm(directory, { force: true, recursive: true })),
  );
});

describe("registered LSP tool", () => {
  test("dispatches every protocol operation through its own tool", async () => {
    const fixture = await createToolFixture();
    const uri = pathToFileURL(fixture.filePath).href;
    const edit = insertion(uri);
    fixture.client.responseByMethod.set("textDocument/rename", edit);
    fixture.client.responseByMethod.set("textDocument/formatting", edit.changes?.[uri] ?? []);
    fixture.client.responseByMethod.set("textDocument/rangeFormatting", edit.changes?.[uri] ?? []);
    fixture.client.responseByMethod.set("textDocument/onTypeFormatting", edit.changes?.[uri] ?? []);
    const hierarchyItem = {
      name: "value",
      kind: 13,
      uri,
      range: { start: { line: 0, character: 0 }, end: { line: 0, character: 5 } },
      selectionRange: { start: { line: 0, character: 0 }, end: { line: 0, character: 5 } },
    };
    fixture.client.responseByMethod.set("textDocument/prepareCallHierarchy", [hierarchyItem]);
    fixture.client.responseByMethod.set("textDocument/prepareTypeHierarchy", [hierarchyItem]);
    fixture.client.responseByMethod.set("textDocument/codeAction", [
      { title: "Run command", command: "example.run" },
      { title: "Apply edit", edit },
    ]);
    fixture.client.capabilities.codeActionProvider = { resolveProvider: true };
    fixture.client.responseByMethod.set("codeAction/resolve", { title: "Apply edit", edit });
    fixture.client.capabilities.documentLinkProvider = { resolveProvider: true };
    fixture.client.responseByMethod.set("textDocument/documentLink", [{ target: uri, data: 1 }]);
    fixture.client.responseByMethod.set("documentLink/resolve", [{ target: uri }]);

    const pos = { file_path: fixture.filePath, line: 1, character: 1 };
    const format = { file_path: fixture.filePath, tab_size: 2, insert_spaces: true };
    const cases: readonly {
      readonly input: LspToolParameters;
      readonly requests: readonly string[];
    }[] = [
      {
        input: { operation: "diagnostics", file_path: fixture.filePath },
        requests: ["textDocument/diagnostic"],
      },
      {
        input: {
          operation: "workspace_diagnostics",
          server_id: "typescript",
          file_path: fixture.filePath,
        },
        requests: ["workspace/diagnostic"],
      },
      { input: { operation: "completion", ...pos }, requests: ["textDocument/completion"] },
      { input: { operation: "hover", ...pos }, requests: ["textDocument/hover"] },
      { input: { operation: "signature_help", ...pos }, requests: ["textDocument/signatureHelp"] },
      { input: { operation: "declaration", ...pos }, requests: ["textDocument/declaration"] },
      { input: { operation: "goto_definition", ...pos }, requests: ["textDocument/definition"] },
      {
        input: { operation: "goto_type_definition", ...pos },
        requests: ["textDocument/typeDefinition"],
      },
      {
        input: { operation: "goto_implementation", ...pos },
        requests: ["textDocument/implementation"],
      },
      { input: { operation: "find_references", ...pos }, requests: ["textDocument/references"] },
      {
        input: { operation: "document_highlights", ...pos },
        requests: ["textDocument/documentHighlight"],
      },
      {
        input: { operation: "document_symbols", file_path: fixture.filePath },
        requests: ["textDocument/foldingRange", "textDocument/documentSymbol"],
      },
      {
        input: { operation: "workspace_symbols", query: "value", file_path: fixture.filePath },
        requests: ["workspace/symbol"],
      },
      {
        input: { operation: "document_links", file_path: fixture.filePath },
        requests: ["textDocument/documentLink", "documentLink/resolve"],
      },
      {
        input: { operation: "call_hierarchy", ...pos },
        requests: ["textDocument/prepareCallHierarchy"],
      },
      {
        input: { operation: "incoming_calls", ...pos },
        requests: ["textDocument/prepareCallHierarchy", "callHierarchy/incomingCalls"],
      },
      {
        input: { operation: "outgoing_calls", ...pos },
        requests: ["textDocument/prepareCallHierarchy", "callHierarchy/outgoingCalls"],
      },
      {
        input: { operation: "type_hierarchy", ...pos },
        requests: ["textDocument/prepareTypeHierarchy"],
      },
      {
        input: { operation: "supertypes", ...pos },
        requests: ["textDocument/prepareTypeHierarchy", "typeHierarchy/supertypes"],
      },
      {
        input: { operation: "subtypes", ...pos },
        requests: ["textDocument/prepareTypeHierarchy", "typeHierarchy/subtypes"],
      },
      {
        input: {
          operation: "selection_ranges",
          file_path: fixture.filePath,
          positions: [{ line: 1, character: 1 }],
        },
        requests: ["textDocument/selectionRange"],
      },
      {
        input: { operation: "folding_ranges", file_path: fixture.filePath },
        requests: ["textDocument/foldingRange"],
      },
      {
        input: { operation: "code_lenses", file_path: fixture.filePath },
        requests: ["textDocument/codeLens"],
      },
      {
        input: { operation: "inlay_hints", file_path: fixture.filePath, range: range() },
        requests: ["textDocument/inlayHint"],
      },
      {
        input: { operation: "document_colors", file_path: fixture.filePath },
        requests: ["textDocument/documentColor"],
      },
      { input: { operation: "format_document", ...format }, requests: ["textDocument/formatting"] },
      {
        input: { operation: "format_range", ...format, range: range() },
        requests: ["textDocument/rangeFormatting"],
      },
      {
        input: {
          operation: "format_on_type",
          ...format,
          line: 1,
          character: 1,
          trigger_character: ";",
        },
        requests: ["textDocument/onTypeFormatting"],
      },
      { input: { operation: "prepare_rename", ...pos }, requests: ["textDocument/prepareRename"] },
      {
        input: { operation: "rename", ...pos, new_name: "renamed" },
        requests: ["textDocument/rename"],
      },
      {
        input: { operation: "code_actions", file_path: fixture.filePath, range: range() },
        requests: ["textDocument/codeAction", "codeAction/resolve"],
      },
    ];

    await executeTool(fixture, { operation: "status" });
    await executeTool(fixture, {
      operation: "capabilities",
      server_id: "typescript",
      file_path: fixture.filePath,
    });
    await executeTool(fixture, {
      operation: "restart",
      server_id: "typescript",
      file_path: fixture.filePath,
    });
    for (const item of cases) {
      fixture.client.requests.length = 0;
      const result = await executeTool(fixture, item.input);
      expect(result.content).toHaveLength(1);
      expect(fixture.client.requests).toEqual(item.requests);
    }

    const preview = await fixture.dependencies.workspaceEdits.createPreview({
      edit,
      serverId: "typescript",
    });
    const prepared = prepareApply(fixture, { preview_id: preview.preview_id });
    const applied = await executeTool(fixture, { operation: "apply", ...prepared });
    expect(applied.details).toMatchObject({ kind: "workspace_edit_apply", state: "applied" });
    await fixture.close();
  });

  test("limits document symbol depth and drops top-level import bindings unless depth is all", async () => {
    const fixture = await createToolFixture();
    await writeFile(fixture.filePath, `${"0123456789\n".repeat(6)}`);
    const span = (line: number) => ({
      start: { line, character: 0 },
      end: { line, character: 10 },
    });
    const sym = (name: string, kind: number, line: number, children: unknown[] = []) => ({
      name,
      kind,
      range: span(line),
      selectionRange: span(line),
      children,
    });
    fixture.client.responseByMethod.set("textDocument/documentSymbol", [
      sym("imported", 13, 0),
      sym("Store", 5, 2, [sym("add", 6, 3, [sym("draft", 13, 4)])]),
    ]);
    fixture.client.responseByMethod.set("textDocument/foldingRange", [
      { startLine: 0, endLine: 1, kind: "imports" },
    ]);

    const outline = await executeTool(fixture, {
      operation: "document_symbols",
      file_path: fixture.filePath,
    });
    const structured = Value.Parse(LspReadOutputSchema, outline.structuredContent);
    expect(structured.results[0]).toMatchObject({ omitted: 2, omitted_imports: 1 });
    expect(JSON.stringify(structured.results[0]?.value)).toContain('"name":"add"');
    expect(JSON.stringify(structured.results[0]?.value)).not.toContain('"name":"imported"');
    expect(JSON.stringify(structured.results[0]?.value)).not.toContain('"name":"draft"');

    fixture.client.requests.length = 0;
    const full = await executeTool(fixture, {
      operation: "document_symbols",
      file_path: fixture.filePath,
      depth: "all",
    });
    expect(fixture.client.requests).toEqual(["textDocument/documentSymbol"]);
    expect(JSON.stringify(full.structuredContent)).toContain('"name":"imported"');
    expect(JSON.stringify(full.structuredContent)).toContain('"name":"draft"');

    // Falls back to listing imports when foldingRange fails.
    fixture.client.failureByMethod.set("textDocument/foldingRange", new Error("timed out"));
    const fallback = await executeTool(fixture, {
      operation: "document_symbols",
      file_path: fixture.filePath,
    });
    expect(JSON.stringify(fallback.structuredContent)).toContain('"name":"imported"');
    await fixture.close();
  });

  test("filters completions by identifier prefix and resolves only kept items", async () => {
    const fixture = await createToolFixture();
    fixture.client.capabilities.completionProvider = { resolveProvider: true };
    const items = [
      { label: "emotion", kind: 6, sortText: "2", data: { token: "private" } },
      { label: "encodeURI", kind: 3 },
      { label: "emoji", kind: 6, sortText: "1" },
      { label: "Emoticon", kind: 7, sortText: "3" },
    ];
    fixture.client.responseByMethod.set("textDocument/completion", { isIncomplete: false, items });
    // oxlint-disable-next-line anti-slop/no-unknown-parameters -- Resolve responder receives opaque protocol item.
    fixture.client.responderByMethod.set("completionItem/resolve", (item: unknown) => ({
      ...Value.Parse(Type.Object({ label: Type.String() }, { additionalProperties: true }), item),
      detail: "resolved",
    }));

    const result = await executeTool(fixture, {
      operation: "completion",
      file_path: fixture.filePath,
      line: 1,
      character: 10,
      limit: 2,
    });

    expect(fixture.client.parametersByMethod.get("completionItem/resolve")).toEqual([
      items[2],
      items[0],
    ]);
    expect(resultText(result)).not.toContain("private");
    expect(result.structuredContent).toMatchObject({
      results: [
        { prefix: "emo", omitted: 1, value: { items: [{ label: "emoji" }, { label: "emotion" }] } },
      ],
    });
    await fixture.close();
  });

  test("warns when other workspace roots exist for references and rename", async () => {
    const fixture = await createToolFixture();
    const cwd = fixture.context.cwd;
    const searchedRoot = resolve(cwd, "packages/a");
    const sourcePath = resolve(searchedRoot, "source.ts");
    await mkdir(searchedRoot, { recursive: true });
    await mkdir(resolve(cwd, "packages/b"), { recursive: true });
    await writeFile(resolve(searchedRoot, "package.json"), "{}\n");
    await writeFile(resolve(cwd, "packages/b/package.json"), "{}\n");
    await writeFile(sourcePath, "export const helper = 1;\n");
    fixture.client.responseByMethod.set("textDocument/references", []);
    fixture.client.responseByMethod.set(
      "textDocument/rename",
      insertion(pathToFileURL(sourcePath).href),
    );
    const manager = new LspServerManager<LspToolServerClient>({
      cwd,
      settings: resolvedSettings(["typescript"], ["package.json"]),
      startClient: async () => fixture.client,
    });
    const deps = { ...fixture.dependencies, manager };

    const refs = await executeTool(
      fixture,
      { operation: "find_references", file_path: sourcePath, line: 1, character: 14 },
      deps,
    );
    const rename = await executeTool(
      fixture,
      { operation: "rename", file_path: sourcePath, line: 1, character: 14, new_name: "renamed" },
      deps,
    );
    expect(refs.structuredContent).toMatchObject({
      warnings: [expect.stringContaining(join("packages", "b"))],
    });
    expect(rename.structuredContent).toMatchObject({
      warnings: [expect.stringContaining(join("packages", "b"))],
    });
    await manager.shutdown();
    await fixture.close();
  });

  describe("workspace warm-up before references and rename", () => {
    async function createWorkspace(packageNames: readonly string[]) {
      const fixture = await createToolFixture();
      const cwd = fixture.context.cwd;
      await writeFile(resolve(cwd, "pnpm-workspace.yaml"), "packages:\n  - packages/*\n");
      for (const name of packageNames) {
        await mkdir(resolve(cwd, "packages", name, "src"), { recursive: true });
        await writeFile(resolve(cwd, "packages", name, "package.json"), "{}\n");
        await writeFile(
          resolve(cwd, "packages", name, "src/index.ts"),
          "export const helper = 1;\n",
        );
      }
      const settings = resolvedSettings(["typescript"], ["package.json"]);
      const def = settings.servers.get("typescript");
      if (def === undefined) throw new Error("Expected typescript definition");
      const manager = new LspServerManager<LspToolServerClient>({
        cwd,
        settings: {
          ...settings,
          servers: new Map([
            ["typescript", { ...def, workspaceRootMarkers: ["pnpm-workspace.yaml"] }],
          ]),
        },
        startClient: async () => fixture.client,
      });
      const sourcePath = resolve(cwd, "packages/a/src/index.ts");
      const references = (warmUp: LspWarmUpLimits = LSP_WARM_UP_LIMITS) =>
        executeTool(
          fixture,
          { operation: "find_references", file_path: sourcePath, line: 1, character: 14 },
          { ...fixture.dependencies, manager, warmUp },
        );
      return {
        fixture,
        cwd,
        manager,
        sourcePath,
        references,
        close: async () => {
          await manager.shutdown();
          await fixture.close();
        },
      };
    }

    test("opens preferred src files up to packageLimit and warns about remaining unloaded packages", async () => {
      const { fixture, cwd, references, close } = await createWorkspace(["a", "b", "c", "d"]);
      const pkgB = resolve(cwd, "packages/b");
      await rm(resolve(pkgB, "src/index.ts"));
      await writeFile(resolve(pkgB, "vitest.config.ts"), "export default {};\n");
      await writeFile(resolve(pkgB, "src/index.d.ts"), "export {};\n");
      await writeFile(resolve(pkgB, "src/index.test.ts"), "export {};\n");
      await writeFile(resolve(pkgB, "src/zeta.ts"), "export const zeta = 1;\n");

      const result = await references({ packageLimit: 2, timeoutMs: 10_000 });
      expect(fixture.client.synchronizedPaths.has(resolve(pkgB, "src/zeta.ts"))).toBe(true);
      expect(fixture.client.synchronizedPaths.size).toBe(3);
      expect(result.structuredContent).toMatchObject({
        warnings: [expect.stringContaining(join("packages", "d"))],
      });
      await close();
    });

    test("survives warm-up sync failure or exhausted budget without failing the search", async () => {
      const { fixture, references, close } = await createWorkspace(["a", "b"]);
      const sync = fixture.client.synchronizeDocument.bind(fixture.client);
      fixture.client.synchronizeDocument = async (filePath, languageId) => {
        if (filePath.includes("packages/b")) throw new Error("not valid UTF-8");
        return sync(filePath, languageId);
      };

      const afterSyncError = await references();
      expect(resultText(afterSyncError)).toContain("has not loaded 1 package");

      const afterBudget = await references({ packageLimit: 10, timeoutMs: 0 });
      expect(afterBudget.structuredContent).toMatchObject({
        warnings: [expect.stringContaining("has not loaded 1 package")],
      });
      await close();
    });
  });

  test("sends overlapping current diagnostics (including range endpoints) for code_actions", async () => {
    const fixture = await createToolFixture();
    await writeFile(fixture.filePath, "const value = missingName();\nconst other = 1;\n");
    const endsAtCursor: Diagnostic = {
      range: { start: { line: 0, character: 6 }, end: { line: 0, character: 11 } },
      message: "ends at cursor",
    };
    const startsAtCursor: Diagnostic = {
      range: { start: { line: 0, character: 11 }, end: { line: 0, character: 13 } },
      message: "starts at cursor",
    };
    const otherLine: Diagnostic = {
      range: { start: { line: 1, character: 0 }, end: { line: 1, character: 5 } },
      message: "other line",
    };
    fixture.client.currentDiagnostics = [endsAtCursor, startsAtCursor, otherLine];

    await executeTool(fixture, {
      operation: "code_actions",
      file_path: fixture.filePath,
      range: { start: { line: 1, character: 12 }, end: { line: 1, character: 12 } },
    });

    expect(fixture.client.parametersByMethod.get("textDocument/codeAction")).toMatchObject([
      { context: { diagnostics: [endsAtCursor, startsAtCursor] } },
    ]);
    await fixture.close();
  });

  test("filters code actions by only_kinds sub-kinds without resolving dropped actions", async () => {
    const fixture = await createToolFixture();
    const uri = pathToFileURL(fixture.filePath).href;
    fixture.client.capabilities.codeActionProvider = { resolveProvider: true };
    fixture.client.responseByMethod.set("textDocument/codeAction", [
      { title: "exact", kind: "quickfix", data: "exact" },
      { title: "sub", kind: "quickfix.import", data: "sub" },
      { title: "not-boundary", kind: "quickfixes", data: "drop1" },
      { title: "other", kind: "refactor", data: "drop2" },
    ]);
    fixture.client.responderByMethod.set("codeAction/resolve", (parameters) => {
      const { data, title, kind } = Value.Parse(
        Type.Object({ data: Type.String(), title: Type.String(), kind: Type.String() }),
        parameters,
      );
      if (data !== "exact" && data !== "sub") throw new Error(`unexpected resolve of ${data}`);
      return { title, kind, edit: insertion(uri) };
    });

    const result = await executeTool(fixture, {
      operation: "code_actions",
      file_path: fixture.filePath,
      range: range(),
      only_kinds: ["quickfix"],
    });

    expect(fixture.client.requests.filter((m) => m === "codeAction/resolve")).toHaveLength(2);
    expect(result.structuredContent).toMatchObject({
      actions: [
        { title: "exact", applicable: true },
        { title: "sub", applicable: true },
      ],
    });
    await fixture.close();
  });

  test("lists code actions across servers and marks invalid edits inapplicable while keeping valid previews", async () => {
    const fixture = await createToolFixture(["typescript", "oxlint"]);
    const uri = pathToFileURL(fixture.filePath).href;
    const missingUri = pathToFileURL(join(fixture.context.cwd, "missing.ts")).href;
    const typescript = new RecordingLspClient();
    const oxlint = new RecordingLspClient();
    typescript.responseByMethod.set("textDocument/codeAction", [
      { title: "Valid fix", kind: "quickfix", edit: insertion(uri) },
      { title: "Invalid fix", kind: "quickfix", edit: insertion(missingUri) },
    ]);
    oxlint.responseByMethod.set("textDocument/codeAction", [
      { title: "Lint fix", kind: "quickfix", edit: insertion(uri) },
    ]);
    const clients = new Map([
      ["typescript", typescript],
      ["oxlint", oxlint],
    ]);
    const manager = new LspServerManager<LspToolServerClient>({
      cwd: fixture.context.cwd,
      settings: resolvedSettings(["typescript", "oxlint"]),
      startClient: async ({ definition }) => clients.get(definition.id) ?? typescript,
    });
    const deps = { ...fixture.dependencies, manager };

    const result = await executeTool(
      fixture,
      { operation: "code_actions", file_path: fixture.filePath, range: range() },
      deps,
    );
    const { actions } = Value.Parse(LspCodeActionsOutputSchema, result.structuredContent);
    expect(actions).toMatchObject([
      { server_id: "typescript", title: "Valid fix", applicable: true },
      {
        server_id: "typescript",
        title: "Invalid fix",
        applicable: false,
        error: expect.any(String),
      },
      { server_id: "oxlint", title: "Lint fix", applicable: true },
    ]);
    for (const action of actions) {
      const previewId = action.preview_id;
      if (previewId !== undefined) {
        expect(() => deps.workspaceEdits.prepareMutationManifest(previewId)).not.toThrow();
      }
    }
    await manager.shutdown();
    await fixture.close();
  });

  test("discards unnamed previews on server failure, input error, or spill failure while keeping named ones", async () => {
    const fixture = await createToolFixture(["typescript", "oxlint"]);
    const uri = pathToFileURL(fixture.filePath).href;
    const typescript = new RecordingLspClient();
    const oxlint = new RecordingLspClient();
    typescript.responseByMethod.set("textDocument/codeAction", [
      { title: "Good fix", kind: "quickfix", edit: insertion(uri) },
    ]);
    oxlint.responseByMethod.set("textDocument/codeAction", [
      { title: "Fail 1", kind: "quickfix", edit: insertion(uri) },
      { title: "Fail 2", kind: "quickfix", edit: insertion(uri) },
    ]);
    const clients = new Map([
      ["typescript", typescript],
      ["oxlint", oxlint],
    ]);
    const manager = new LspServerManager<LspToolServerClient>({
      cwd: fixture.context.cwd,
      settings: resolvedSettings(["typescript", "oxlint"]),
      startClient: async ({ definition }) => clients.get(definition.id) ?? typescript,
    });
    const deps = { ...fixture.dependencies, manager };
    const store = deps.workspaceEdits;
    const realCreatePreview = store.createPreview.bind(store);
    const createPreview = vi.spyOn(store, "createPreview");
    let oxlintCount = 0;
    createPreview.mockImplementation(async (input) => {
      if (input.serverId === "oxlint" && ++oxlintCount === 2) throw new Error("store failure");
      return realCreatePreview(input);
    });

    const result = await executeTool(
      fixture,
      { operation: "code_actions", file_path: fixture.filePath, range: range() },
      deps,
    );
    const { actions } = Value.Parse(LspCodeActionsOutputSchema, result.structuredContent);
    const named = actions.flatMap((action) => action.preview_id ?? []);
    const created = await createdPreviewIds(createPreview);
    expect(named).toHaveLength(1);
    expect(created).toHaveLength(2);
    expect(() => store.prepareMutationManifest(named[0] ?? "")).not.toThrow();
    for (const id of created.filter((item) => !named.includes(item))) {
      expect(() => store.prepareMutationManifest(id)).toThrow();
    }

    // Spill failure discards rename preview while holding an earlier server-initiated preview.
    createPreview.mockRestore();
    const held = await store.createPreview({ edit: insertion(uri), serverId: "typescript" });
    const spillSpy = vi.spyOn(store, "createPreview");
    typescript.responseByMethod.set("textDocument/rename", {
      changes: {
        [uri]: [
          {
            range: { start: { line: 0, character: 0 }, end: { line: 0, character: 0 } },
            newText: "added\n".repeat(3000),
          },
        ],
      },
    });
    const badSessionFiles: LspSessionFiles = {
      ...fixture.sessionFiles,
      writeResultSpill: async () => {
        throw new Error("disk full");
      },
    };
    await expect(
      executeTool(
        fixture,
        {
          operation: "rename",
          file_path: fixture.filePath,
          line: 1,
          character: 1,
          new_name: "renamed",
          server_id: "typescript",
        },
        { ...deps, sessionFiles: badSessionFiles },
      ),
    ).rejects.toThrow("disk full");
    for (const id of await createdPreviewIds(spillSpy)) {
      expect(() => store.prepareMutationManifest(id)).toThrow();
    }
    const next = await executeTool(fixture, { operation: "status" }, deps);
    expect(next.structuredContent).toMatchObject({ server_preview_ids: [held.preview_id] });
    await manager.shutdown();
    await fixture.close();
  });

  test("gets workspace diagnostics across matching servers, narrows by server_id, and normalizes paths", async () => {
    const fixture = await createToolFixture(["typescript", "oxlint", "failing"]);
    const typescript = new RecordingLspClient();
    const oxlint = new RecordingLspClient();
    const failing = new RecordingLspClient();
    failing.workspaceDiagnosticsFailure = new Error("expected failure");
    typescript.workspaceDiagnosticsResult = { status: "unsupported" };
    oxlint.workspaceDiagnosticsResult = {
      status: "fresh",
      source: "workspace_pull",
      diagnosticsByUri: new Map([
        [
          pathToFileURL(fixture.filePath).href,
          [
            {
              range: { start: { line: 0, character: 15 }, end: { line: 0, character: 17 } },
              message: "emoji",
            },
          ],
        ],
      ]),
    };
    const clients = new Map([
      ["typescript", typescript],
      ["oxlint", oxlint],
      ["failing", failing],
    ]);
    const manager = new LspServerManager<LspToolServerClient>({
      cwd: fixture.context.cwd,
      settings: resolvedSettings(["typescript", "oxlint", "failing"]),
      startClient: async ({ definition }) => clients.get(definition.id) ?? typescript,
    });
    const deps = { ...fixture.dependencies, manager };

    const all = await executeTool(
      fixture,
      { operation: "workspace_diagnostics", file_path: fixture.filePath },
      deps,
    );
    expect(Value.Parse(LspReadOutputSchema, all.structuredContent)).toMatchObject({
      results: [
        { server_id: "typescript", value: { status: "unsupported" } },
        {
          server_id: "oxlint",
          value: {
            diagnosticsByUri: [
              {
                uri: fixture.filePath,
                value: [
                  { range: { start: { line: 1, character: 16 }, end: { line: 1, character: 17 } } },
                ],
              },
            ],
          },
        },
      ],
      warnings: [expect.stringContaining("expected failure")],
    });

    const narrowed = await executeTool(
      fixture,
      { operation: "workspace_diagnostics", file_path: fixture.filePath, server_id: "oxlint" },
      deps,
    );
    expect(Value.Parse(LspReadOutputSchema, narrowed.structuredContent)).toMatchObject({
      results: [{ server_id: "oxlint" }],
      warnings: [],
    });
    await manager.shutdown();
    await fixture.close();
  });

  test("normalizes multi-file incoming calls, unreadable URIs, and stale positions with warnings", async () => {
    const fixture = await createToolFixture();
    const unicodeCaller = resolve(fixture.context.cwd, "unicode-caller.ts");
    const truncated = resolve(fixture.context.cwd, "truncated.ts");
    await writeFile(unicodeCaller, "const 😀 = callee();\n");
    await writeFile(truncated, "x\n");
    const span = (line: number, start: number, end: number) => ({
      start: { line, character: start },
      end: { line, character: end },
    });
    fixture.client.responseByMethod.set("textDocument/prepareCallHierarchy", [
      {
        name: "callee",
        kind: 12,
        uri: pathToFileURL(fixture.filePath).href,
        range: span(0, 0, 0),
        selectionRange: span(0, 0, 0),
      },
    ]);
    fixture.client.responseByMethod.set("callHierarchy/incomingCalls", [
      {
        from: {
          name: "caller",
          kind: 12,
          uri: pathToFileURL(unicodeCaller).href,
          range: span(0, 0, 0),
          selectionRange: span(0, 0, 0),
        },
        fromRanges: [span(0, 11, 17)],
      },
    ]);
    const calls = await executeTool(fixture, {
      operation: "incoming_calls",
      file_path: fixture.filePath,
      line: 1,
      character: 1,
    });
    expect(calls.structuredContent).toMatchObject({
      results: [{ value: [{ from: { uri: unicodeCaller }, fromRanges: [span(1, 11, 17)] }] }],
    });

    const classUri = "jdt://contents/rt.jar/java.lang/String.class";
    fixture.client.responseByMethod.set("textDocument/definition", [
      { uri: classUri, range: span(120, 40, 46) },
      { uri: pathToFileURL(truncated).href, range: span(5, 2, 4) },
    ]);
    const def = await executeTool(fixture, {
      operation: "goto_definition",
      file_path: fixture.filePath,
      line: 1,
      character: 1,
    });
    expect(def.structuredContent).toMatchObject({
      results: [
        {
          value: [
            { uri: classUri, range: span(121, 41, 47) },
            { uri: truncated, range: span(6, 3, 5) },
          ],
        },
      ],
      warnings: [expect.stringContaining("approximate"), expect.stringContaining("truncated.ts")],
    });
    await fixture.close();
  });

  test("returns partial-failure details when Workspace Edit rollback leaves a changed file", async () => {
    const fixture = await createToolFixture();
    const secondFile = resolve(fixture.context.cwd, "second.ts");
    await writeFile(secondFile, "second");
    let replacements = 0;
    const failingFiles: LspWorkspaceEditFileOperations = {
      ...nodeLspWorkspaceEditFileOperations,
      async replaceFile(path, contents, mode) {
        replacements++;
        if (replacements >= 2) throw new Error(`injected replacement failure ${replacements}`);
        await nodeLspWorkspaceEditFileOperations.replaceFile(path, contents, mode);
      },
    };
    const workspaceEdits = new LspWorkspaceEditStore({ fileOperations: failingFiles });
    const deps = { ...fixture.dependencies, workspaceEdits };
    const preview = await workspaceEdits.createPreview({
      edit: {
        changes: {
          [pathToFileURL(fixture.filePath).href]: [
            {
              newText: "changed",
              range: { start: { line: 0, character: 0 }, end: { line: 0, character: 5 } },
            },
          ],
          [pathToFileURL(secondFile).href]: [
            {
              newText: "changed",
              range: { start: { line: 0, character: 0 }, end: { line: 0, character: 6 } },
            },
          ],
        },
      },
      serverId: "typescript",
    });
    const prepared = prepareApply(fixture, { preview_id: preview.preview_id }, deps);
    const result = await executeTool(fixture, { operation: "apply", ...prepared }, deps);
    expect(result.isError).toBe(true);
    expect(result.details).toMatchObject({
      kind: "workspace_edit_apply",
      changed_paths: [fixture.filePath],
      state: "partial_failure",
    });
    expect(result.structuredContent).toMatchObject({
      preview_id: preview.preview_id,
      state: "partial_failure",
      changed_paths: [fixture.filePath],
    });
    await fixture.close();
  });

  test("revalidates hook-mutated apply manifests, rejects bad inputs, and spills oversized output", async () => {
    const fixture = await createToolFixture();
    await expect(
      executeTool(fixture, {
        operation: "hover",
        file_path: fixture.filePath,
        line: 0,
        character: 1,
      }),
    ).rejects.toThrow("Pi LSP: invalid tool arguments");

    const preview = await fixture.dependencies.workspaceEdits.createPreview({
      edit: insertion(pathToFileURL(fixture.filePath).href),
      serverId: "typescript",
    });
    const prepared = prepareApply(fixture, {
      preview_id: preview.preview_id,
      mutation_manifest: [{ operation: "delete", path: fixture.filePath }],
    });
    expect(prepared.mutation_manifest).toEqual([{ operation: "modify", path: fixture.filePath }]);
    await expect(
      executeTool(fixture, {
        operation: "apply",
        ...prepared,
        mutation_manifest: [{ operation: "delete", path: fixture.filePath }],
      }),
    ).rejects.toThrow("Mutation Manifest changed after argument preparation");

    fixture.client.responseByMethod.set("workspace/symbol", [{ name: "x".repeat(60 * 1024) }]);
    const spillResult = await executeTool(fixture, {
      operation: "workspace_symbols",
      query: "x",
      file_path: fixture.filePath,
    });
    expect(spillResult.details).toMatchObject({
      kind: "operation",
      spill_path: expect.any(String),
    });
    if (spillResult.details.kind !== "operation" || spillResult.details.spill_path === undefined) {
      throw new Error("Expected Result Spill path");
    }
    expect(await readFile(spillResult.details.spill_path, "utf8")).toContain("x".repeat(1000));
    await fixture.close();
  });
});
