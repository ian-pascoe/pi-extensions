import { access, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import {
  createEditTool,
  DefaultResourceLoader,
  ExtensionRunner,
  ModelRegistry,
  ModelRuntime,
  SessionManager,
  type SessionStartEvent,
  type ToolResultEvent,
  withFileMutationQueue,
} from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, test } from "vite-plus/test";
import { createPiFormatterExtension } from "../src/pi-formatter-extension.js";
import type { FormatterSettingsDocumentInput } from "../src/pi-formatter-settings.js";

const temporaryDirectories: string[] = [];

interface FormatterHarness {
  readonly cwd: string;
  readonly runner: ExtensionRunner;
}

interface FormatterTestToolResult {
  readonly details: ToolResultEvent["details"];
  readonly input: ToolResultEvent["input"];
}

async function makeTemporaryDirectory(prefix: string): Promise<string> {
  const directory = await mkdtemp(resolve(tmpdir(), prefix));
  temporaryDirectories.push(directory);
  return directory;
}

async function createFormatterHarness(
  globalSettings: FormatterSettingsDocumentInput,
  signal?: AbortSignal,
): Promise<FormatterHarness> {
  const cwd = await makeTemporaryDirectory("pi-formatter-extension-cwd-");
  const agentDirectory = await makeTemporaryDirectory("pi-formatter-extension-agent-");
  const sessionDirectory = await makeTemporaryDirectory("pi-formatter-extension-session-");
  await writeFile(resolve(agentDirectory, "settings.json"), JSON.stringify(globalSettings));
  await mkdir(resolve(cwd, ".pi"));
  await writeFile(resolve(cwd, ".pi/settings.json"), "{}");

  const sessionManager = SessionManager.create(cwd, sessionDirectory);
  const resourceLoader = new DefaultResourceLoader({
    cwd,
    agentDir: agentDirectory,
    extensionFactories: [
      {
        name: "pi-formatter-lifecycle-test",
        factory: createPiFormatterExtension(() => agentDirectory),
      },
    ],
    noContextFiles: true,
    noPromptTemplates: true,
    noSkills: true,
    noThemes: true,
  });
  await resourceLoader.reload();
  const extensions = resourceLoader.getExtensions();
  expect(extensions.errors).toEqual([]);

  const modelRuntime = await ModelRuntime.create({
    authPath: resolve(agentDirectory, "auth.json"),
    modelsPath: null,
    refreshOnCreate: false,
  });
  const runner = new ExtensionRunner(
    extensions.extensions,
    extensions.runtime,
    cwd,
    sessionManager,
    new ModelRegistry(modelRuntime),
  );
  const noop = () => undefined;
  runner.bindCore(
    {
      sendMessage: noop,
      sendUserMessage: noop,
      appendEntry: noop,
      setSessionName: noop,
      getSessionName: noop,
      setLabel: noop,
      getActiveTools: () => [],
      getAllTools: () => [],
      getSettings: () => ({}),
      setActiveTools: noop,
      refreshTools: noop,
      getCommands: () => [],
      setModel: async () => true,
      getThinkingLevel: () => "medium",
      setThinkingLevel: noop,
    },
    {
      getModel: noop,
      getScopedModels: () => [],
      isIdle: () => true,
      isProjectTrusted: () => true,
      getSignal: () => signal,
      abort: noop,
      hasPendingMessages: () => false,
      shutdown: noop,
      getContextUsage: noop,
      compact: noop,
      getSystemPrompt: () => "Pi Formatter lifecycle test",
    },
  );
  runner.setUIContext({ ...runner.getUIContext(), notify: noop }, "rpc");
  await runner.emit({ type: "session_start", reason: "startup" } satisfies SessionStartEvent);
  return { cwd, runner };
}

function formatterDefinition(args: readonly string[]) {
  return { command: process.execPath, args, files: { extensions: [".txt"] } };
}

function toolResultEvent(toolName: string, result: FormatterTestToolResult): ToolResultEvent {
  return {
    type: "tool_result",
    toolName,
    toolCallId: "call-1",
    input: result.input,
    content: [{ type: "text", text: "changed" }],
    details: result.details,
    isError: false,
  };
}

const SLOW_TRIM_SCRIPT =
  "const fs=require('node:fs');const p=process.argv[1];const t=fs.readFileSync(p,'utf8');fs.writeFileSync('formatter-read','');setTimeout(()=>fs.writeFileSync(p,t.replace(/ +$/gm,'')),300)";

const WRAPPER_CHILD_SCRIPT =
  "const fs=require('node:fs');fs.writeFileSync('child-started','');const parent=process.ppid;const poll=setInterval(()=>{try{process.kill(parent,0)}catch{clearInterval(poll);setTimeout(()=>fs.writeFileSync(process.argv[1],'late\\n'),200)}},20)";
const WRAPPER_SCRIPT = `require('node:child_process').spawn(process.execPath,['-e',${JSON.stringify(WRAPPER_CHILD_SCRIPT)},process.argv[1]],{stdio:['ignore','ignore','inherit']});setInterval(()=>{},1000)`;

async function waitForPath(path: string, timeoutMs = 5_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    try {
      await access(path);
      return;
    } catch {
      if (Date.now() > deadline) throw new Error(`timed out waiting for ${path}`);
      await delay(10);
    }
  }
}

function lastText(result: { content?: ToolResultEvent["content"] } | undefined): string {
  const block = result?.content?.at(-1);
  if (block?.type !== "text") throw new Error("expected the last content block to be text");
  return block.text;
}

afterEach(async () => {
  await Promise.all(
    temporaryDirectories
      .splice(0)
      .map((directory) => rm(directory, { force: true, recursive: true })),
  );
});

describe("Pi Formatter extension lifecycle", () => {
  test("formats every apply_patch destination and runs a workspace formatter once", async () => {
    const perFileScript =
      "const fs=require('node:fs');const p=process.argv[1];fs.appendFileSync(p,':'+process.env.PI_FORMATTER_TEST)";
    const workspaceScript =
      "const fs=require('node:fs');const p='workspace-runs';const n=fs.existsSync(p)?+fs.readFileSync(p,'utf8'):0;fs.writeFileSync(p,String(n+1))";
    const harness = await createFormatterHarness({
      formatter: {
        formatters: {
          perFile: {
            ...formatterDefinition(["-e", perFileScript, "$FILE"]),
            environment: { PI_FORMATTER_TEST: "formatted" },
          },
          workspace: formatterDefinition(["-e", workspaceScript]),
        },
      },
    });
    const first = resolve(harness.cwd, "first.txt");
    const second = resolve(harness.cwd, "second.txt");
    await Promise.all([writeFile(first, "one"), writeFile(second, "two")]);

    const result = await harness.runner.emitToolResult(
      toolResultEvent("apply_patch", {
        input: {},
        details: {
          status: "success",
          result: {
            changedFiles: [first],
            createdFiles: [second],
            deletedFiles: [],
            movedFiles: [],
          },
        },
      }),
    );

    expect(lastText(result)).toContain("Formatted by perFile: first.txt: line 1 changed");
    expect(lastText(result)).toContain("Formatted by perFile: second.txt: line 1 changed");
    expect(await readFile(first, "utf8")).toBe("one:formatted");
    expect(await readFile(second, "utf8")).toBe("two:formatted");
    expect(await readFile(resolve(harness.cwd, "workspace-runs"), "utf8")).toBe("1");
  });

  test("resolves nearest root marker and gates activation on requireRootMarker", async () => {
    const script =
      "const fs=require('node:fs');const p=process.argv[1];fs.appendFileSync(p,':'+process.cwd())";
    const harness = await createFormatterHarness({
      formatter: {
        formatters: {
          gated: {
            ...formatterDefinition(["-e", script, "$FILE"]),
            requireRootMarker: true,
            rootMarkers: ["formatter.config.json"],
          },
        },
      },
    });
    const packageRoot = resolve(harness.cwd, "packages/example");
    const filePath = resolve(packageRoot, "src/rooted.txt");
    await mkdir(resolve(packageRoot, "src"), { recursive: true });
    await writeFile(filePath, "root");

    await harness.runner.emitToolResult(
      toolResultEvent("write", { input: { path: filePath }, details: undefined }),
    );
    expect(await readFile(filePath, "utf8")).toBe("root");

    await writeFile(resolve(packageRoot, "formatter.config.json"), "{}");
    await harness.runner.emitToolResult(
      toolResultEvent("write", { input: { path: filePath }, details: undefined }),
    );
    expect(await readFile(filePath, "utf8")).toBe(`root:${packageRoot}`);
  });

  test("preserves lsp_apply structuredContent and ignores non-apply LSP results", async () => {
    const harness = await createFormatterHarness({
      formatter: {
        formatters: { broken: formatterDefinition(["-e", "process.exit(3)", "$FILE"]) },
      },
    });
    const filePath = resolve(harness.cwd, "structured.txt");
    await writeFile(filePath, "original");
    const input = {
      preview_id: "preview-1",
      mutation_manifest: [{ operation: "modify", path: filePath }],
    };
    const applyDetails = {
      kind: "workspace_edit_apply",
      state: "applied",
      changed_paths: [filePath],
    };
    const structuredContent = { preview_id: "preview-1", state: "applied", truncated: false };

    expect(
      await harness.runner.emitToolResult(
        toolResultEvent("lsp_rename", { input, details: applyDetails }),
      ),
    ).toBeUndefined();
    expect(
      await harness.runner.emitToolResult(
        toolResultEvent("lsp_apply", {
          input,
          details: { kind: "workspace_edit_preview", state: "available" },
        }),
      ),
    ).toBeUndefined();

    const applied = await harness.runner.emitToolResult({
      ...toolResultEvent("lsp_apply", { input, details: applyDetails }),
      structuredContent,
    });
    expect(lastText(applied)).toContain("Pi Formatter: broken failed");
    expect(applied?.structuredContent).toEqual(structuredContent);
  });

  test("warns without changing mutation success and continues after spawn or exit failures", async () => {
    const harness = await createFormatterHarness({
      formatter: {
        formatters: {
          invalidSpawn: { ...formatterDefinition(["$FILE"]), command: "\0" },
          broken: formatterDefinition([
            "-e",
            "console.error('expected stderr');process.exit(7)",
            "$FILE",
          ]),
          later: formatterDefinition([
            "-e",
            "require('node:fs').appendFileSync(process.argv[1],':continued')",
            "$FILE",
          ]),
        },
      },
    });
    const filePath = resolve(harness.cwd, "failure.txt");
    await writeFile(filePath, "original");

    const result = await harness.runner.emitToolResult(
      toolResultEvent("write", { input: { path: filePath }, details: undefined }),
    );

    expect(result).toMatchObject({ isError: false });
    expect(lastText(result)).toMatch(
      /Pi Formatter: invalidSpawn failed .*failure\.txt \(spawn error\)/,
    );
    expect(lastText(result)).toMatch(
      /Pi Formatter: broken failed .*failure\.txt \(exit code 7\): expected stderr/,
    );
    expect(await readFile(filePath, "utf8")).toBe("original:continued");
  });

  test("queues a concurrent edit behind an active slow format so neither overwrites the other", async () => {
    const harness = await createFormatterHarness({
      formatter: { formatters: { trim: formatterDefinition(["-e", SLOW_TRIM_SCRIPT, "$FILE"]) } },
    });
    const filePath = resolve(harness.cwd, "values.txt");
    await writeFile(filePath, "a = 1  \nb = 2\n");

    const written = harness.runner.emitToolResult(
      toolResultEvent("write", { input: { path: filePath }, details: undefined }),
    );
    await waitForPath(resolve(harness.cwd, "formatter-read"));
    const edited = await createEditTool(harness.cwd).execute("edit-1", {
      path: filePath,
      edits: [{ oldText: "b = 2", newText: "b = 20" }],
    });

    expect(lastText(await written)).toContain("Formatted by trim: line 1 changed");
    expect(await readFile(filePath, "utf8")).toBe("a = 1\nb = 20\n");
    expect(
      await harness.runner.emitToolResult({
        ...toolResultEvent("edit", { input: { path: filePath }, details: edited.details }),
        content: edited.content,
      }),
    ).toBeUndefined();
  });

  test("takes mixed-case path locks in Pi LSP order to prevent deadlock", async () => {
    const harness = await createFormatterHarness({
      formatter: {
        formatters: {
          trim: formatterDefinition([
            "-e",
            "const fs=require('node:fs');const p=process.argv[1];fs.writeFileSync(p,fs.readFileSync(p,'utf8').trimEnd()+'\\n')",
            "$FILE",
          ]),
        },
      },
    });
    const lower = resolve(harness.cwd, "app.txt");
    const upper = resolve(harness.cwd, "Button.txt");
    await Promise.all([writeFile(lower, "app  \n"), writeFile(upper, "Button  \n")]);
    let releaseEdit = (): void => undefined;
    const edit = withFileMutationQueue(
      lower,
      () => new Promise<void>((release) => (releaseEdit = release)),
    );
    const [first, second] = [upper, lower].sort((left, right) => left.localeCompare(right));
    if (first === undefined || second === undefined) throw new Error("expected two paths");
    const workspaceEditApply = withFileMutationQueue(first, () =>
      withFileMutationQueue(second, async () => undefined),
    );

    const formatted = harness.runner.emitToolResult(
      toolResultEvent("apply_patch", {
        input: {},
        details: {
          status: "success",
          result: {
            changedFiles: [lower, upper],
            createdFiles: [],
            deletedFiles: [],
            movedFiles: [],
          },
        },
      }),
    );
    await delay(200);
    releaseEdit();

    const outcome = await Promise.race([
      Promise.all([edit, workspaceEditApply, formatted]).then(() => "settled"),
      delay(5_000).then(() => "deadlocked"),
    ]);
    expect(outcome).toBe("settled");
    expect(await readFile(lower, "utf8")).toBe("app\n");
    expect(await readFile(upper, "utf8")).toBe("Button\n");
  });

  test("skips a file deleted by a mutation queued ahead of formatting", async () => {
    const harness = await createFormatterHarness({
      formatter: {
        formatters: {
          perFile: formatterDefinition([
            "-e",
            "require('node:fs').readFileSync(process.argv[1])",
            "$FILE",
          ]),
          workspace: formatterDefinition(["-e", "require('node:fs').writeFileSync('ran','1')"]),
        },
      },
    });
    const filePath = resolve(harness.cwd, "doomed.txt");
    await writeFile(filePath, "doomed\n");
    let deleteNow = (): void => undefined;
    const deletion = withFileMutationQueue(filePath, async () => {
      await new Promise<void>((release) => (deleteNow = release));
      await rm(filePath);
    });

    const written = harness.runner.emitToolResult(
      toolResultEvent("write", { input: { path: filePath }, details: undefined }),
    );
    await delay(200);
    deleteNow();
    await deletion;

    expect(await written).toBeUndefined();
    await expect(access(resolve(harness.cwd, "ran"))).rejects.toThrow();
  });

  test("waits for a timed-out or aborted formatter's process tree and skips remaining formatters", async () => {
    const timedOut = await createFormatterHarness({
      formatter: {
        timeoutMs: 1_500,
        formatters: { wrapper: formatterDefinition(["-e", WRAPPER_SCRIPT, "$FILE"]) },
      },
    });
    const lateFile = resolve(timedOut.cwd, "late.txt");
    await writeFile(lateFile, "early\n");
    const timeoutResult = await timedOut.runner.emitToolResult(
      toolResultEvent("write", { input: { path: lateFile }, details: undefined }),
    );
    expect(await readFile(lateFile, "utf8")).toBe("late\n");
    expect(lastText(timeoutResult)).toMatch(/wrapper failed .*late\.txt \(timeout after 1500ms\)/);

    const controller = new AbortController();
    const aborted = await createFormatterHarness(
      {
        formatter: {
          formatters: {
            wrapper: formatterDefinition(["-e", WRAPPER_SCRIPT, "$FILE"]),
            after: formatterDefinition(["-e", "require('node:fs').writeFileSync('after-ran','')"]),
          },
        },
      },
      controller.signal,
    );
    const abortFile = resolve(aborted.cwd, "abort.txt");
    await writeFile(abortFile, "early\n");
    const abortPromise = aborted.runner.emitToolResult(
      toolResultEvent("write", { input: { path: abortFile }, details: undefined }),
    );
    await waitForPath(resolve(aborted.cwd, "child-started"));
    controller.abort();

    expect(lastText(await abortPromise)).toMatch(/wrapper failed .*abort\.txt \(spawn error\)/);
    expect(await readFile(abortFile, "utf8")).toBe("late\n");
    await expect(access(resolve(aborted.cwd, "after-ran"))).rejects.toThrow();
  });
});
