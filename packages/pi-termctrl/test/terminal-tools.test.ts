import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ImageContent, TextContent } from "@earendil-works/pi-ai";
import type { ExtensionToolContext } from "@earendil-works/pi-coding-agent";
import { raiseQueuedSteer, settleQueuedSteers } from "@ian-pascoe/pi-utils/queued-steer";
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  test,
  vi,
} from "vite-plus/test";
import type { LineByteLimits } from "../src/pi-termctrl-settings.js";
import { TermctrlRegistry } from "../src/termctrl-registry.js";
import {
  createTerminalListTool,
  createTerminalSendTool,
  createTerminalStartTool,
  createTerminalStopTool,
  createTerminalWaitTool,
  type TerminalToolRuntime,
} from "../src/terminal-tools.js";
import { FakeDriverFactory, type FakeTerminal } from "./fake-driver.js";

let scrollback: LineByteLimits | undefined;
let workDir: string;

beforeAll(async () => {
  workDir = await realpath(await mkdtemp(join(tmpdir(), "pi-termctrl-tools-")));
});

afterAll(async () => {
  await rm(workDir, { recursive: true, force: true });
});

function toolContext(owner: string): ExtensionToolContext {
  const context = {
    get cwd() {
      return workDir;
    },
    sessionManager: { getSessionId: () => owner },
  };
  // SAFETY: the Terminal tools read only `cwd` and `sessionManager.getSessionId()` from the context.
  return context as ExtensionToolContext;
}

function textOf(result: { readonly content: readonly (TextContent | ImageContent)[] }): string {
  const [first] = result.content;
  return first?.type === "text" ? first.text : "";
}

function createHarness() {
  const drivers = new FakeDriverFactory();
  const registry = TermctrlRegistry.acquire({
    createDriver: drivers.create,
    pollIntervalMs: 60_000,
  });
  const runtime: TerminalToolRuntime = {
    registry,
    shell: () => ({ shell: "/bin/bash", args: ["-c"], commandPrefix: "shopt -s expand_aliases" }),
    viewport: () => ({ cols: 100, rows: 30 }),
    scrollback: () => scrollback,
  };
  return {
    drivers,
    runtime,
    start: createTerminalStartTool(runtime),
    send: createTerminalSendTool(runtime),
    stop: createTerminalStopTool(runtime),
    list: createTerminalListTool(registry),
    wait: createTerminalWaitTool({ registry, exitTailLines: () => 2 }),
  };
}

let harness: ReturnType<typeof createHarness>;
const root = toolContext("root");
const realSetTimeout = globalThis.setTimeout;

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
  scrollback = { maxLines: 100, maxBytes: 16 * 1024 };
  harness = createHarness();
});

afterEach(async () => {
  vi.useRealTimers();
  settleQueuedSteers("root");
  settleQueuedSteers("child");
  await TermctrlRegistry.teardownForTests();
});

async function timed<T>(run: Promise<T>): Promise<{ readonly value: T; readonly elapsed: number }> {
  const startedAt = Date.now();
  let settled: { value: T } | undefined;
  void run.then((value) => {
    settled = { value };
  });
  while (settled === undefined) {
    if (vi.getTimerCount() > 0) await vi.advanceTimersByTimeAsync(10);
    else await new Promise((resolve) => realSetTimeout(resolve, 1));
  }
  return { value: settled.value, elapsed: Date.now() - startedAt };
}

const runStart = (
  params: Parameters<typeof harness.start.execute>[1],
  ctx = root,
  signal?: AbortSignal,
) => harness.start.execute("call", params, signal, undefined, ctx);

const runSend = (
  params: Parameters<typeof harness.send.execute>[1],
  ctx = root,
  signal?: AbortSignal,
) => harness.send.execute("call", params, signal, undefined, ctx);

const runStop = (params: Parameters<typeof harness.stop.execute>[1], ctx = root) =>
  harness.stop.execute("call", params, undefined, undefined, ctx);

const runWait = (params: Parameters<typeof harness.wait.execute>[1], ctx = root) =>
  harness.wait.execute("call", params, undefined, undefined, ctx);

async function startTerminal(prepare?: (terminal: FakeTerminal) => void) {
  harness.drivers.onLaunch = (terminal) => {
    terminal.screen = ">>> ";
    terminal.lastOutputAt = Date.now() - 1_000;
    prepare?.(terminal);
  };
  const { value } = await timed(runStart({ command: "python3" }));
  return { result: value, terminal: harness.drivers.terminal(0) };
}

describe("terminal_start", () => {
  test("launches with Pi's shell prefix, viewport, and resolved cwd, and rejects missing cwd", async () => {
    await mkdir(join(workDir, "sub"), { recursive: true });
    harness.drivers.onLaunch = (terminal) => {
      terminal.screen = ">>> ";
      terminal.lastOutputAt = Date.now() - 1_000;
    };
    const { value } = await timed(runStart({ command: "python3", cwd: "sub" }));
    expect(harness.drivers.terminal(0).request).toEqual({
      id: "t1",
      command: ["/bin/bash", "-c", "shopt -s expand_aliases\npython3"],
      cwd: join(workDir, "sub"),
      viewport: { cols: 100, rows: 30 },
    });
    expect(value.structuredContent).toEqual({
      id: "t1",
      state: "running",
      settle_reason: "quiet",
      changed: true,
      cursor: null,
      screen: ">>> ",
      scrolled_off: "",
    });
    await expect(runStart({ command: "ls", cwd: "nope" })).rejects.toThrow(
      `Working directory does not exist: ${join(workDir, "nope")}`,
    );
    expect(harness.runtime.registry.entries()).toHaveLength(1);
  });

  test("returns immediately when the process exits during launch", async () => {
    harness.drivers.onLaunch = (terminal) => {
      terminal.alwaysBusy = true;
      terminal.screen = "bye";
      terminal.exitWith({ code: 3, signal: null });
    };
    const { value, elapsed } = await timed(runStart({ command: "false" }));
    expect(elapsed).toBeLessThan(100);
    expect(value.structuredContent).toMatchObject({
      state: "exited",
      exit_code: 3,
      settle_reason: "exited",
      screen: "bye",
    });
  });
});

describe("terminal_send and settling", () => {
  test("types text, presses keys, settles at 500 ms under continuous output, and falls back when idle is unreported", async () => {
    const { terminal } = await startTerminal();
    terminal.alwaysBusy = true;
    const { value, elapsed } = await timed(
      runSend({ id: "t1", text: "print(1)", keys: ["Enter", "Control+C"] }),
    );
    expect(terminal.typed).toEqual(["print(1)"]);
    expect(terminal.pressed).toEqual([["Enter", "Control+C"]]);
    expect(elapsed).toBeGreaterThanOrEqual(500);
    expect(elapsed).toBeLessThan(600);
    expect(value.structuredContent).toMatchObject({
      changed: false,
      state: "running",
      settle_reason: "timeout",
    });

    terminal.alwaysBusy = false;
    terminal.reportsIdle = false;
    setTimeout(() => {
      terminal.screen = ">>> tick";
    }, 1_000);
    const poll = await timed(runSend({ id: "t1" }));
    expect(poll.elapsed).toBeGreaterThanOrEqual(1_250);
    expect(poll.elapsed).toBeLessThan(1_400);
    expect(poll.value.structuredContent).toMatchObject({
      changed: true,
      settle_reason: "quiet",
      screen: ">>> tick",
    });
  });

  test("wait_for_text matches literals and regexes only after the screen changes", async () => {
    const { terminal } = await startTerminal((self) => {
      self.screen = ">>> 6*7\n42\n>>> ";
    });
    terminal.alwaysBusy = true;
    terminal.onInput = (self) => {
      setTimeout(() => {
        self.screen = "Build finished in 12s";
      }, 300);
    };
    // "42" was already on screen, so matching "2" must wait for the new output at 300 ms.
    const literal = await timed(
      runSend({ id: "t1", text: "make\n", wait_for_text: "2", wait_ms: 5_000 }),
    );
    expect(literal.elapsed).toBeGreaterThanOrEqual(300);
    expect(literal.elapsed).toBeLessThan(400);
    expect(literal.value.structuredContent).toMatchObject({
      settle_reason: "matched",
      screen: "Build finished in 12s",
    });

    terminal.screen = "";
    const regex = await timed(
      runSend({ id: "t1", text: "make\n", wait_for_text: "/FINISHED in \\d+s/i", wait_ms: 5_000 }),
    );
    expect(regex.value.structuredContent).toMatchObject({ settle_reason: "matched" });
  });

  test("tracks scrolled-off lines across sends, trims anchor cleanly, and flags missing output on overflow", async () => {
    const numbers = (from: number, to: number) =>
      Array.from({ length: to - from + 1 }, (_, index) => String(from + index));
    const { result, terminal } = await startTerminal((self) => {
      self.logLines = numbers(1, 10);
      self.screen = numbers(6, 10).join("\n");
    });
    expect(result.structuredContent).toMatchObject({ scrolled_off: "1\n2\n3\n4\n5" });

    terminal.onInput = (self) => {
      self.logLines = numbers(5, 16);
      self.screen = numbers(12, 16).join("\n");
    };
    const trimmed = await timed(runSend({ id: "t1", text: "x" }));
    expect(trimmed.value.structuredContent).toMatchObject({ scrolled_off: "11" });
    expect(trimmed.value.structuredContent).not.toHaveProperty("output_missing");

    terminal.onInput = (self) => {
      self.logLines = numbers(101, 110);
      self.screen = numbers(106, 110).join("\n");
    };
    const overflow = await timed(runSend({ id: "t1", text: "x" }));
    expect(overflow.value.structuredContent).toMatchObject({
      scrolled_off: numbers(101, 105).join("\n"),
      output_missing: true,
    });
  });

  test("rejects unknown keys, exited Terminals, foreign sessions, and Background jobs without sending input", async () => {
    const { terminal } = await startTerminal();
    await expect(runSend({ id: "t1", text: "a", keys: ["Enter", "Ctrl+C"] })).rejects.toThrow(
      "Unknown keys: Ctrl+C",
    );
    await expect(runSend({ id: "t1" }, toolContext("child"))).rejects.toThrow("Unknown id t1");

    harness.runtime.registry.createJob("root", "sleep 9", () => ({
      logPath: "/tmp/b1.log",
      stop: () => {},
      tail: () => "",
      removeLog: async () => {},
    }));
    await expect(runSend({ id: "b1", text: "x" })).rejects.toThrow(
      "Background job, which accepts no input",
    );

    terminal.exitWith({ code: 3, signal: null });
    await expect(runSend({ id: "t1", text: "a" })).rejects.toThrow(
      "exited with code 3 and accepts no input",
    );
    expect(terminal.typed).toEqual([]);
  });

  test("yields early with settle_reason steered on Queued Steer while leaving the Terminal running", async () => {
    const { terminal } = await startTerminal();
    terminal.alwaysBusy = true;
    const polling = runSend({ id: "t1" });
    await vi.advanceTimersByTimeAsync(2_000);
    raiseQueuedSteer("root");
    const value = await polling;
    expect(value.structuredContent).toMatchObject({ settle_reason: "steered", state: "running" });
    expect(harness.runtime.registry.get("t1")?.state).toBe("running");
  });
});

describe("Screen Delta", () => {
  function draw(
    terminal: FakeTerminal,
    rows: readonly string[],
    cursor: readonly [number, number] | null,
    scrolled: readonly string[] = [],
  ): void {
    terminal.logLines = [...scrolled, ...rows];
    terminal.screen = rows.join("\n");
    terminal.cursor = cursor === null ? null : { x: cursor[1] - 1, y: cursor[0] - 1 };
  }

  test("emits a Screen Delta for growing and scrolling REPL output", async () => {
    const { terminal } = await startTerminal((self) => {
      draw(self, [">>> 1+1", "2", ">>> "], [3, 5]);
    });
    terminal.onInput = (self) => draw(self, [">>> 1+1", "2", ">>> 2+2", "4", ">>> "], [5, 5]);
    const grown = (await timed(runSend({ id: "t1", text: "2+2\n" }))).value;
    expect(grown.structuredContent).toMatchObject({
      changed: true,
      cursor: { row: 5, column: 5 },
      screen_from_row: 3,
    });
    expect(textOf(grown)).toContain("rows 3-5 of 5; rows above unchanged) ---\n>>> 2+2\n4\n>>> ");

    terminal.onInput = (self) =>
      draw(self, ["2", ">>> 2+2", "4", ">>> 3+3", "6", ">>> "], [6, 5], [">>> 1+1"]);
    const scrolled = (await timed(runSend({ id: "t1", text: "3+3\n" }))).value;
    expect(scrolled.structuredContent).toMatchObject({ scrolled_off: "", screen_from_row: 4 });
  });

  test("falls back to full screen when rows above cursor change or full_screen is set, and omits unchanged screens", async () => {
    const { terminal } = await startTerminal((self) => {
      draw(self, ["top", "b", ">>> "], [3, 5]);
    });
    const unchanged = (await timed(runSend({ id: "t1", text: "x" }))).value;
    expect(unchanged.structuredContent).toMatchObject({ changed: false });
    expect(textOf(unchanged)).not.toContain("--- screen");

    const forced = (await timed(runSend({ id: "t1", text: "x", full_screen: true }))).value;
    expect(textOf(forced)).toContain("--- screen ---\ntop\nb\n>>> ");
    expect(forced.structuredContent).not.toHaveProperty("screen_from_row");

    terminal.onInput = (self) => draw(self, ["TOP", "b", ">>> x"], [3, 6]);
    const aboveChanged = (await timed(runSend({ id: "t1", text: "x" }))).value;
    expect(textOf(aboveChanged)).toContain("--- screen ---\nTOP\nb\n>>> x");
    expect(aboveChanged.structuredContent).not.toHaveProperty("screen_from_row");
  });
});

describe("per-Terminal queueing", () => {
  async function startEchoTerminal() {
    harness.drivers.onLaunch = (terminal) => {
      terminal.screen = ">>> ";
      terminal.lastOutputAt = Date.now() - 1_000;
      terminal.onInput = (self) => {
        self.screen = self.typed.join("|");
      };
    };
    await timed(runStart({ command: "python3" }));
    return harness.drivers.terminal(0);
  }

  async function failure(call: Promise<unknown>): Promise<string> {
    try {
      await call;
      return "resolved";
    } catch (error) {
      return error instanceof Error ? error.message : String(error);
    }
  }

  test("serializes parallel sends and removes an aborted queued send without disturbing neighbors", async () => {
    const terminal = await startEchoTerminal();
    terminal.alwaysBusy = true;
    const controller = new AbortController();
    const running = runSend({ id: "t1", text: "a" });
    const aborted = failure(runSend({ id: "t1", text: "b" }, root, controller.signal));
    const last = runSend({ id: "t1", text: "c" });
    setTimeout(() => controller.abort(), 100);

    const { value } = await timed(Promise.all([running, aborted, last]));
    expect(value[1]).toContain("cancelled before it started");
    expect(value[0].structuredContent).toMatchObject({ settle_reason: "timeout", screen: "a" });
    expect(value[2].structuredContent).toMatchObject({ screen: "a|c" });
    expect(terminal.typed).toEqual(["a", "c"]);
  });

  test("orders stop behind send (omitting unchanged screen) and rejects sends queued behind stop", async () => {
    const terminal = await startEchoTerminal();
    const send = runSend({ id: "t1", text: "a" });
    const stop = runStop({ id: "t1" });
    const late = failure(runSend({ id: "t1", text: "late" }));
    const { value } = await timed(Promise.all([send, stop, late]));
    expect(value[0].structuredContent).toMatchObject({ screen: "a" });
    expect(value[1].structuredContent).toEqual({
      id: "t1",
      kind: "terminal",
      state: "exited",
      signal: "SIGKILL",
      changed: false,
    });
    expect(value[2]).toContain("Unknown id t1");
    expect(terminal.typed).toEqual(["a"]);
  });
});

describe("terminal_stop and terminal_list", () => {
  test("stop omits the middle of large scrollback, writes full output, and keeps it until session shutdown", async () => {
    const rows = Array.from({ length: 200 }, (_, index) => `row ${index}`);
    const { terminal } = await startTerminal((self) => {
      self.logLines = [">>> "];
    });
    terminal.logLines = [">>> ", ...rows, ">>> exit()"];
    terminal.screen = ">>> exit()";
    const { value } = await timed(runStop({ id: "t1" }));
    expect(terminal.stopCalls).toBe(1);
    expect(value.structuredContent).toMatchObject({
      id: "t1",
      kind: "terminal",
      state: "exited",
      changed: true,
      screen: ">>> exit()",
    });
    expect(value.details.scrolled_off.split("\n")).toEqual([
      ...rows.slice(0, 50),
      "[… 101 lines omitted …]",
      ...rows.slice(151),
    ]);
    expect(harness.runtime.registry.entries()).toEqual([]);

    const path = value.details.full_output_path ?? "";
    expect(await readFile(path, "utf8")).toBe(`${rows.join("\n")}\n>>> exit()`);
    await harness.runtime.registry.shutdownOwner("child");
    expect(existsSync(path)).toBe(true);
    await harness.runtime.registry.shutdownOwner("root");
    expect(existsSync(path)).toBe(false);
  });

  test("list reports Terminals and Background jobs separately and marks exited entries seen", async () => {
    await startTerminal();
    harness.runtime.registry.createJob("root", "npm test", () => ({
      logPath: "/tmp/pi-termctrl/b1.log",
      stop: () => {},
      tail: () => "",
      removeLog: async () => {},
    }));
    harness.runtime.registry.jobExited("b1", { code: 0, signal: null });
    const { value } = await timed(harness.list.execute("call", {}, undefined, undefined, root));
    expect(value.structuredContent).toEqual({
      terminals: [{ id: "t1", command: "python3", state: "running", age_seconds: 0 }],
      background_jobs: [
        {
          id: "b1",
          command: "npm test",
          state: "exited",
          exit_code: 0,
          age_seconds: 0,
          log_path: "/tmp/pi-termctrl/b1.log",
        },
      ],
    });
    expect(harness.runtime.registry.get("b1")?.seen).toBe(true);
  });
});

describe("terminal_wait", () => {
  function job(command: string, output = "") {
    return harness.runtime.registry.createJob("root", command, (id) => ({
      logPath: `/tmp/pi-termctrl/${id}.log`,
      stop: () => {},
      tail: () => output,
      removeLog: async () => {},
    }));
  }

  function collectDeliveries(): string[] {
    const delivered: string[] = [];
    harness.runtime.registry.bindOwner("root", (notices) => {
      delivered.push(...notices.map((notice) => notice.id));
      return true;
    });
    return delivered;
  }

  const flushNotifications = () => new Promise((resolve) => setImmediate(resolve));

  test("returns at the first exit with its tail, suppresses Exit notification, and reports running entries", async () => {
    const delivered = collectDeliveries();
    job("npm test", "one\ntwo\nthree\n");
    job("sleep 100");
    const waiting = runWait({});
    await vi.advanceTimersByTimeAsync(1_000);
    harness.runtime.registry.jobExited("b1", { code: 1, signal: null });
    const value = await waiting;
    await flushNotifications();

    expect(value.structuredContent).toEqual({
      reason: "exited",
      exited: [
        {
          id: "b1",
          kind: "background_job",
          command: "npm test",
          exit_code: 1,
          duration_ms: 1_000,
          output: "two\nthree",
          log_path: "/tmp/pi-termctrl/b1.log",
        },
      ],
      running: [{ id: "b2", kind: "background_job", command: "sleep 100", age_seconds: 1 }],
    });
    expect(delivered).toEqual([]);
    expect(harness.runtime.registry.get("b1")?.seen).toBe(true);
  });

  test("reports an already-queued exit immediately without notifying, and an exit after timeout still notifies", async () => {
    const delivered = collectDeliveries();
    job("make", "built");
    harness.runtime.registry.jobExited("b1", { code: 0, signal: null });
    const queued = await timed(runWait({}));
    await flushNotifications();
    expect(queued.elapsed).toBeLessThanOrEqual(10);
    expect(queued.value.structuredContent).toMatchObject({
      reason: "exited",
      exited: [{ id: "b1" }],
    });
    expect(delivered).toEqual([]);

    job("sleep 100");
    const timedOut = await timed(runWait({ wait_ms: 3_000 }));
    expect(timedOut.value.structuredContent).toMatchObject({ reason: "timeout", exited: [] });
    harness.runtime.registry.jobExited("b2", { code: 0, signal: null });
    await flushNotifications();
    expect(delivered).toEqual(["b2"]);
  });

  test("returns early on Queued Steer, clamps wait_ms to 5 minutes, handles nothing_running, and rejects foreign ids", async () => {
    const empty = await timed(runWait({}));
    expect(empty.value.structuredContent).toEqual({
      reason: "nothing_running",
      exited: [],
      running: [],
    });

    harness.runtime.registry.createJob("child", "sleep 100", (id) => ({
      logPath: `/tmp/pi-termctrl/${id}.log`,
      stop: () => {},
      tail: () => "",
      removeLog: async () => {},
    }));
    await expect(runWait({ ids: ["b1"] })).rejects.toThrow("Unknown id b1");

    job("sleep 100");
    const waiting = runWait({ wait_ms: 3_600_000 });
    await vi.advanceTimersByTimeAsync(2_000);
    raiseQueuedSteer("root");
    expect((await waiting).structuredContent).toMatchObject({ reason: "steered", exited: [] });

    settleQueuedSteers("root");
    const clamped = await timed(runWait({}));
    expect(clamped.elapsed).toBeGreaterThanOrEqual(300_000);
    expect(clamped.elapsed).toBeLessThan(300_200);
  });
});
