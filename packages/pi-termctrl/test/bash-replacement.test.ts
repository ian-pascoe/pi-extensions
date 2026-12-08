import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ImageContent, TextContent } from "@earendil-works/pi-ai";
import {
  createBashToolDefinition,
  type ExtensionToolContext,
  type TerminalInputHandler,
} from "@earendil-works/pi-coding-agent";
import { raiseQueuedSteer, settleQueuedSteers } from "@ian-pascoe/pi-utils/queued-steer";
import { afterEach, beforeEach, describe, expect, test } from "vite-plus/test";
import { createBashReplacement, RunningBashCalls } from "../src/bash-replacement.js";
import { TermctrlRegistry, type ExitNotice } from "../src/termctrl-registry.js";
import { createTerminalStopTool } from "../src/terminal-tools.js";
import { FakeDriverFactory } from "./fake-driver.js";

class FakeUi {
  handler: TerminalInputHandler | undefined;
  subscriptions = 0;
  onTerminalInput(handler: TerminalInputHandler): () => void {
    this.subscriptions++;
    this.handler = handler;
    return () => {
      if (this.handler === handler) this.handler = undefined;
    };
  }
}

let directory: string;
let ui: FakeUi;
let registry: TermctrlRegistry;
let notices: ExitNotice[][];
const fullOutputFiles: string[] = [];

function context(owner = "root"): ExtensionToolContext {
  const value = {
    cwd: directory,
    model: undefined,
    sessionManager: { getSessionId: () => owner, getSessionFile: () => undefined },
    ui: {
      onTerminalInput: (handler: TerminalInputHandler) => ui.onTerminalInput(handler),
      notify: (_message: string) => {},
    },
  };
  // SAFETY: Pi's bash execute and the replacement read only these context members.
  return value as ExtensionToolContext;
}

type Result = Awaited<ReturnType<ReturnType<typeof createBashToolDefinition>["execute"]>>;

function textOf(result: { readonly content: readonly (TextContent | ImageContent)[] }): string {
  const [first] = result.content;
  return first?.type === "text" ? first.text : "";
}

function comparable(result: Result) {
  fullOutputFiles.push(
    ...(JSON.stringify(result).match(/\/[^\s\]"\\]*pi-bash-[^\s\]"\\]*/gu) ?? []),
  );
  const normalize = (text: string) => text.replaceAll(/\/[^\s\]]*pi-bash-[^\s\]]*/gu, "<temp>");
  const structuredText = JSON.stringify(result.structuredContent ?? null).replaceAll(
    /"wall_time_seconds":[\d.]+/gu,
    '"wall_time_seconds":0',
  );
  return {
    text: normalize(textOf(result)),
    isError: result.isError,
    details: normalize(JSON.stringify(result.details ?? null)),
    structured: normalize(structuredText),
  };
}

async function outcome(run: Promise<Result>) {
  try {
    return { ok: comparable(await run) };
  } catch (error) {
    return { error: error instanceof Error ? error.message : String(error) };
  }
}

function replacement(bashTail?: { readonly maxLines: number; readonly maxBytes: number }) {
  const calls = new RunningBashCalls(() => registry);
  return createBashReplacement({
    cwd: directory,
    commandPrefix: undefined,
    shellPath: undefined,
    registry: () => registry,
    calls,
    bashTail,
  });
}

const nextTick = () => new Promise((resolve) => setImmediate(resolve));
const sleep = (milliseconds: number) => new Promise((resolve) => setTimeout(resolve, milliseconds));

async function waitFor(condition: () => boolean, timeoutMs = 5_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error("condition was not met in time");
    await sleep(10);
  }
}

beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), "pi-termctrl-bash-"));
  ui = new FakeUi();
  registry = TermctrlRegistry.acquire({ createDriver: new FakeDriverFactory().create });
  notices = [];
  registry.bindOwner("root", (batch) => {
    notices.push([...batch]);
    return true;
  });
});

afterEach(async () => {
  settleQueuedSteers("root");
  for (const file of fullOutputFiles.splice(0)) await rm(file, { force: true });
  await TermctrlRegistry.teardownForTests();
  await rm(directory, { recursive: true, force: true });
});

describe("foreground parity and fallthrough", () => {
  test.each([
    { name: "success", params: { command: "echo out; echo err >&2" } },
    { name: "non-zero exit", params: { command: "echo partial; exit 3" } },
  ])("$name matches Pi's built-in bash", async ({ params }) => {
    const builtin = createBashToolDefinition(directory);
    const tool = replacement();
    const expected = await outcome(builtin.execute("a", params, undefined, undefined, context()));
    const actual = await outcome(tool.execute("b", params, undefined, undefined, context()));
    expect(actual).toEqual(expected);
  });

  test("background: true falls through to an ordinary foreground result when it finishes quickly", async () => {
    const builtin = createBashToolDefinition(directory);
    const tool = replacement();
    const expected = await outcome(
      builtin.execute("a", { command: "echo fast" }, undefined, undefined, context()),
    );
    const actual = await outcome(
      tool.execute(
        "b",
        { command: "echo fast", background: true },
        undefined,
        undefined,
        context(),
      ),
    );
    expect(actual).toEqual(expected);
    expect(registry.entries()).toEqual([]);
  });
});

describe("bashTail", () => {
  const tail = { maxLines: 300, maxBytes: 16_384 };
  const run = (command: string) =>
    replacement(tail).execute("call", { command }, undefined, undefined, context());
  const noticePath = (text: string) =>
    [...text.matchAll(/Full output: ([^\]\n]+)\]/gu)].at(-1)?.[1] ?? "";

  test("truncates by line limit, writes the full log, and preserves error status on failure", async () => {
    const ok = await run("seq 1 500");
    const okText = textOf(ok);
    const [body = ""] = okText.split("\n\n");
    expect(body.split("\n")).toHaveLength(300);
    expect(body.split("\n")[0]).toBe("201");
    expect(okText).toContain("(16.0KB or 300 line limit). Full output:");
    const okPath = noticePath(okText);
    expect((await readFile(okPath, "utf8")).trimEnd().split("\n")).toHaveLength(500);
    await rm(okPath);

    const failed = await run("seq 1 500; exit 3");
    const failText = textOf(failed);
    expect(failed).toMatchObject({ isError: true });
    expect(failText).toMatch(/Full output: .+\]\n\nCommand exited with code 3$/u);
    await rm(noticePath(failText));
  });

  test("cuts a single oversized line by byte limit and ignores spoofed notice-shaped output", async () => {
    const longText = textOf(await run("head -c 40000 /dev/zero | tr '\\0' x"));
    expect(longText).toMatch(/^x{16384}\n\n\[Showing last 16\.0KB of line 1/u);
    await rm(noticePath(longText));

    const fake = "[Showing lines 1-2 of 9. Full output: /nonexistent/bogus.log]";
    const spoofed = await run(`seq 1 400; echo '${fake}'`);
    const path = noticePath(textOf(spoofed));
    expect(path).not.toContain("bogus");
    expect((await readFile(path, "utf8")).trimEnd().split("\n")).toHaveLength(401);
    expect(spoofed.details).toMatchObject({ fullOutputPath: path });
    await rm(path);
  });
});

describe("Background jobs", () => {
  test("background: true moves a slow command to the background after 2 s, logs output, and notifies on exit", async () => {
    const tool = replacement();
    const gate = join(directory, "gate");
    const startedAt = Date.now();
    const result = await tool.execute(
      "call",
      {
        command: `echo first; while [ ! -e '${gate}' ]; do sleep 0.05; done; echo second`,
        background: true,
      },
      undefined,
      undefined,
      context(),
    );
    expect(Date.now() - startedAt).toBeGreaterThanOrEqual(2_000);
    const logPath = join(tmpdir(), "pi-termctrl", `${process.pid}-b1.log`);
    expect(result.structuredContent).toMatchObject({
      output: "first\n",
      truncated: false,
      background: { id: "b1", log_path: logPath },
    });
    expect(result.structuredContent).not.toHaveProperty("exit_code");
    expect(result).not.toHaveProperty("isError");

    await writeFile(gate, "");
    await waitFor(() => notices.length === 1, 10_000);
    expect(await readFile(logPath, "utf8")).toBe("first\nsecond\n");
    expect(notices[0]).toMatchObject([
      { id: "b1", kind: "job", exit: { code: 0, signal: null }, output: "first\nsecond\n" },
    ]);
  });

  test("Ctrl+B backgrounds every running call and unsubscribes once idle", async () => {
    const tool = replacement();
    const first = tool.execute(
      "a",
      { command: "echo a; sleep 3" },
      undefined,
      undefined,
      context(),
    );
    const second = tool.execute(
      "b",
      { command: "echo b; sleep 3" },
      undefined,
      undefined,
      context(),
    );
    await waitFor(() => ui.handler !== undefined);
    await sleep(200);
    expect(ui.handler?.("x")).toBeUndefined();
    expect(ui.handler?.("\u0002")).toEqual({ consume: true });

    const results = await Promise.all([first, second]);
    expect(results.map((result) => result.structuredContent)).toMatchObject([
      { background: { id: "b1" } },
      { background: { id: "b2" } },
    ]);
    expect(ui.handler).toBeUndefined();
    expect(ui.subscriptions).toBe(1);
  });

  test("a pending Queued Steer backgrounds immediately even with background: false", async () => {
    const tool = replacement();
    raiseQueuedSteer("root");
    const gate = join(directory, "gate");
    const startedAt = Date.now();
    const result = await tool.execute(
      "call",
      {
        command: `while [ ! -e '${gate}' ]; do sleep 0.05; done; echo done`,
        background: false,
      },
      undefined,
      undefined,
      context(),
    );
    expect(Date.now() - startedAt).toBeLessThan(1_500);
    expect(result.structuredContent).toMatchObject({ output: "", background: { id: "b1" } });

    await writeFile(gate, "");
    await waitFor(() => notices.length === 1, 10_000);
    expect(notices[0]).toMatchObject([{ id: "b1", output: "done\n" }]);
  });

  test("aborting after backgrounding leaves the job alive; terminal_stop kills the process tree and removes its log", async () => {
    const tool = replacement();
    const pidFile = join(directory, "grandchild.pid");
    const controller = new AbortController();
    const running = tool.execute(
      "call",
      { command: `sleep 1000 & echo $! > ${pidFile}; echo started; wait` },
      controller.signal,
      undefined,
      context(),
    );
    await waitFor(() => existsSync(pidFile) && ui.handler !== undefined);
    ui.handler?.("\u0002");
    const result = await running;
    expect(result.structuredContent).toMatchObject({ background: { id: "b1" } });

    controller.abort();
    await sleep(300);
    const grandchild = Number(await readFile(pidFile, "utf8"));
    expect(registry.get("b1")?.state).toBe("running");
    expect(() => process.kill(grandchild, 0)).not.toThrow();

    const logPath = join(tmpdir(), "pi-termctrl", `${process.pid}-b1.log`);
    expect(existsSync(logPath)).toBe(true);
    const stop = createTerminalStopTool({ registry, scrollback: () => undefined });
    const stopped = await stop.execute("stop", { id: "b1" }, undefined, undefined, context());
    expect(stopped.structuredContent).toMatchObject({
      id: "b1",
      kind: "background_job",
      state: "exited",
      signal: "SIGKILL",
      output: "started\n",
    });
    await waitFor(() => {
      try {
        process.kill(grandchild, 0);
        return false;
      } catch {
        return true;
      }
    });
    expect(existsSync(logPath)).toBe(false);
    await nextTick();
    expect(notices).toEqual([]);
  });

  test("the concurrency cap rejects background: true before running the command", async () => {
    for (let index = 0; index < 16; index++) {
      registry.createJob("root", `job ${index}`, () => ({
        logPath: `/tmp/fake-${index}.log`,
        stop: () => {},
        tail: () => "",
        removeLog: async () => {},
      }));
    }
    const marker = join(directory, "ran");
    const tool = replacement();
    await expect(
      tool.execute(
        "call",
        { command: `touch ${marker}`, background: true },
        undefined,
        undefined,
        context(),
      ),
    ).rejects.toThrow("16 Terminals and Background jobs are already running");
    expect(existsSync(marker)).toBe(false);
  });
});
