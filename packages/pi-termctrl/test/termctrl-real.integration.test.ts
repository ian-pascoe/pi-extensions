import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getShellConfig, type ExtensionToolContext } from "@earendil-works/pi-coding-agent";
import { afterAll, afterEach, beforeAll, describe, expect, test } from "vite-plus/test";
import { DEFAULT_TERMCTRL_SETTINGS } from "../src/pi-termctrl-settings.js";
import { resolveTermctrlBinary } from "../src/termctrl-binary.js";
import { createTermctrlDriver } from "../src/termctrl-driver.js";
import { TermctrlRegistry } from "../src/termctrl-registry.js";
import {
  createTerminalSendTool,
  createTerminalStartTool,
  createTerminalStopTool,
  parseWaitPattern,
  type TerminalToolRuntime,
} from "../src/terminal-tools.js";

const binary = resolveTermctrlBinary();

let directory: string;
const owner = "real-binary-test";

function toolContext(): ExtensionToolContext {
  const context = { cwd: directory, sessionManager: { getSessionId: () => owner } };
  // SAFETY: the Terminal tools read only `cwd` and `sessionManager.getSessionId()` from the context.
  return context as ExtensionToolContext;
}

function createTools() {
  if (binary.kind !== "available") throw new Error(binary.reason);
  const path = binary.path;
  const registry = TermctrlRegistry.acquire({ createDriver: () => createTermctrlDriver(path) });
  const shell = getShellConfig();
  const runtime: TerminalToolRuntime = {
    registry,
    shell: () => ({ shell: shell.shell, args: shell.args, commandPrefix: undefined }),
    viewport: () => ({ cols: 80, rows: 12 }),
    scrollback: () => DEFAULT_TERMCTRL_SETTINGS.scrollback,
  };
  return {
    registry,
    start: createTerminalStartTool(runtime),
    send: createTerminalSendTool(runtime),
    stop: createTerminalStopTool(runtime),
  };
}

async function untilScreenShows(
  tools: ReturnType<typeof createTools>,
  context: ExtensionToolContext,
  result: { readonly details: { readonly id: string; readonly screen: string } },
  pattern: string,
) {
  if (parseWaitPattern(pattern)(result.details.screen)) return result;
  return tools.send.execute(
    "send",
    { id: result.details.id, wait_for_text: pattern, wait_ms: 10_000 },
    undefined,
    undefined,
    context,
  );
}

beforeAll(async () => {
  directory = await mkdtemp(join(tmpdir(), "pi-termctrl-real-"));
});

afterAll(async () => {
  await rm(directory, { recursive: true, force: true });
});

afterEach(async () => {
  await TermctrlRegistry.teardownForTests();
});

describe.skipIf(binary.kind !== "available")("real termctrl binary", () => {
  // Real PTY + wire protocol: verifies full-screen rendering, PageDown key encoding, and clean exit.
  test("drives a full-screen TUI", { timeout: 20_000 }, async () => {
    const file = join(directory, "numbers.txt");
    await writeFile(
      file,
      Array.from({ length: 200 }, (_, index) => `line ${index + 1}`).join("\n"),
    );
    const tools = createTools();
    const context = toolContext();
    const started = await tools.start.execute(
      "start",
      { command: `less ${file}`, wait_ms: 10_000 },
      undefined,
      undefined,
      context,
    );
    const first = await untilScreenShows(tools, context, started, "line 1");
    expect(first.details.screen).toContain("line 1");

    const paged = await tools.send.execute(
      "send",
      { id: "t1", keys: ["PageDown"], wait_for_text: "/^line 12$/m", wait_ms: 10_000 },
      undefined,
      undefined,
      context,
    );
    expect(paged.details.screen).toContain("line 12");
    expect(paged.details.screen).not.toContain("line 1\n");
    expect(paged.details.changed).toBe(true);

    const quit = await tools.send.execute(
      "send",
      { id: "t1", text: "q", wait_ms: 5_000 },
      undefined,
      undefined,
      context,
    );
    expect(quit.details).toMatchObject({ state: "exited", exit_code: 0 });
  });

  // Real OS signal escalation: verifies terminal_stop kills a PID that traps INT/TERM/HUP.
  test("terminal_stop stops a process that ignores signals", { timeout: 20_000 }, async () => {
    const tools = createTools();
    const context = toolContext();
    const pidFile = join(directory, "stubborn.pid");
    const started = await tools.start.execute(
      "start",
      { command: `trap '' INT TERM HUP; echo $$ > ${pidFile}; echo stubborn; sleep 1000` },
      undefined,
      undefined,
      context,
    );
    await untilScreenShows(tools, context, started, "/^stubborn$/m");
    const pid = Number(await readFile(pidFile, "utf8"));
    expect(() => process.kill(pid, 0)).not.toThrow();

    const stopped = await tools.stop.execute("stop", { id: "t1" }, undefined, undefined, context);
    expect(stopped.details).toMatchObject({ id: "t1", state: "exited", changed: false });
    expect(tools.registry.entries()).toEqual([]);
    expect(() => process.kill(pid, 0)).toThrow();
  });
});
