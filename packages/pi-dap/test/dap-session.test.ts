import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, test } from "vite-plus/test";
import { DapSession, type DapSessionSnapshot } from "../src/dap-session.js";
import { createDapSessionFiles, type DapSessionFiles } from "../src/dap-session-files.js";
import type { ResolvedDapSettings } from "../src/pi-dap-settings.js";

const temporaryDirectories: string[] = [];
const openSessionFiles: DapSessionFiles[] = [];
const fakeAdapterPath = resolve(import.meta.dirname, "fixtures/fake-dap-session-adapter.mjs");
const fakeJsDebugPath = resolve(import.meta.dirname, "fixtures/fake-js-debug-adapter.mjs");

function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function waitFor(check: () => boolean | Promise<boolean>): Promise<void> {
  const deadline = Date.now() + 2_000;
  while (!(await check())) {
    if (Date.now() >= deadline) throw new Error("DAP session test timed out waiting for state");
    await new Promise((resolveWait) => setTimeout(resolveWait, 10));
  }
}

async function createSession(
  profileArguments: Readonly<
    Record<string, null | boolean | number | string | readonly string[]>
  > = {
    stopOnEntry: true,
  },
  executionMs = 200,
  observation: {
    readonly onSnapshotChange?: (snapshot: DapSessionSnapshot) => void;
    readonly onUnexpectedFailure?: (error: Error) => void;
  } = {},
) {
  const cwd = await mkdtemp(join(tmpdir(), "pi-dap-session-project-"));
  temporaryDirectories.push(cwd);
  const files = await createDapSessionFiles(cwd);
  openSessionFiles.push(files);
  const settings: ResolvedDapSettings = {
    adapters: new Map([
      [
        "node",
        {
          id: "node",
          command: process.execPath,
          args: [fakeAdapterPath],
          environment: {},
          transport: { type: "stdio" },
        },
      ],
    ]),
    profiles: new Map([["node", { id: "node", adapterId: "node", arguments: profileArguments }]]),
    timeouts: { executionMs, requestMs: 1_000, shutdownMs: 500, startupMs: 1_000 },
    warnings: [],
  };
  return {
    cwd,
    session: new DapSession({ cwd, settings, sessionFiles: files, ...observation }),
  };
}

/** A DapSession over TCP against the fake two-channel vscode-js-debug adapter. */
async function createJsDebugSession(
  script: string,
  profileArguments: Readonly<Record<string, string>> = {},
  shutdownMs = 500,
  executionMs = 5_000,
): Promise<DapSession> {
  const cwd = await mkdtemp(join(tmpdir(), "pi-dap-session-js-debug-"));
  temporaryDirectories.push(cwd);
  const files = await createDapSessionFiles(cwd);
  openSessionFiles.push(files);
  const settings: ResolvedDapSettings = {
    adapters: new Map([
      [
        "node",
        {
          id: "node",
          command: process.execPath,
          args: [fakeJsDebugPath, "$PORT"],
          environment: { FAKE_JS_DEBUG_SCRIPT: script },
          transport: { type: "tcp", host: "127.0.0.1", port: 0 },
        },
      ],
    ]),
    profiles: new Map([
      [
        "node",
        { id: "node", adapterId: "node", arguments: { type: "pwa-node", ...profileArguments } },
      ],
    ]),
    timeouts: { executionMs, requestMs: 2_000, shutdownMs, startupMs: 5_000 },
    warnings: [],
  };
  return new DapSession({ cwd, settings, sessionFiles: files });
}

afterEach(async () => {
  await Promise.all(openSessionFiles.splice(0).map((files) => files.close()));
  await Promise.all(
    temporaryDirectories
      .splice(0)
      .map((directory) => rm(directory, { force: true, recursive: true })),
  );
});

describe("DapSession with vscode-js-debug channels and Child sessions", () => {
  test.each([
    ["target channel ends first", "target-first", {}, 3],
    ["Debuggee stderr on target channel cannot spoof exit code", "spoof", {}, 0],
    [
      "outputCapture std never takes an exit code from output",
      "root-first",
      { outputCapture: "std" },
      undefined,
    ],
  ])("%s", async (_name, script, profile, exitCode) => {
    const session = await createJsDebugSession(script, profile);

    const result = await session.launch();

    expect(result.snapshot.state).toBe("terminated");
    if (exitCode === undefined) {
      expect(Object.hasOwn(result.snapshot, "exitCode")).toBe(false);
    } else {
      expect(result.snapshot).toMatchObject({ exitCode });
    }
    await session.shutdown();
  });

  test("reports simultaneous child stops one at a time, each routed to its own target", async () => {
    const session = await createJsDebugSession("children");
    await session.setBreakpoints({ filePath: "/src/shared.js", breakpoints: [{ line: 3 }] });

    const first = await session.launch();
    const firstName = first.stop?.childSession;
    expect(first.snapshot).toMatchObject({ state: "stopped", stopReason: "breakpoint" });
    expect(["worker-a", "worker-b"]).toContain(firstName);
    expect(first.stop?.hitBreakpointIds).toEqual([1]);
    expect((await session.stack()).stackFrames?.at(0)?.name).toBe(firstName);
    expect((await session.evaluate({ expression: "where" })).evaluation?.result).toBe(firstName);
    expect(
      (await session.setBreakpoints({ filePath: "/src/shared.js", breakpoints: [{ line: 3 }] }))
        .breakpoints,
    ).toEqual([expect.objectContaining({ id: 1, verified: true })]);

    const second = await session.continue();
    const secondName = second.stop?.childSession;
    expect(second.snapshot).toMatchObject({ state: "stopped", stopReason: "breakpoint" });
    expect(secondName).toBe(firstName === "worker-a" ? "worker-b" : "worker-a");
    expect((await session.evaluate({ expression: "where" })).evaluation?.result).toBe(secondName);
    expect(first.snapshot).not.toMatchObject({
      threadId: "threadId" in second.snapshot ? second.snapshot.threadId : undefined,
    });

    const finished = await session.continue();
    expect(finished.snapshot).toMatchObject({ state: "terminated", exitCode: 0 });
    await session.shutdown();
  });

  test("pause stops the primary target and every Child session, reporting one stop at a time", async () => {
    const session = await createJsDebugSession("child-running", {}, 500, 300);
    expect((await session.launch()).snapshot.state).toBe("running");

    const stops = [await session.pause(), await session.continue()];

    expect(stops.map(({ snapshot }) => snapshot)).toEqual([
      expect.objectContaining({ state: "stopped", stopReason: "pause" }),
      expect.objectContaining({ state: "stopped", stopReason: "pause" }),
    ]);
    expect(stops.map(({ stop }) => stop?.childSession ?? "primary").sort()).toEqual([
      "primary",
      "worker-a",
    ]);
    expect((await session.continue()).snapshot.state).toBe("running");
    await session.shutdown();
  });
});

describe("DapSession", () => {
  test("applies Desired Breakpoints before configuration and supports inspection, stepping, and stop", async () => {
    const { cwd, session } = await createSession({ requireBreakpoint: true, stopOnEntry: true });
    const programPath = resolve(cwd, "program.ts");

    await expect(session.continue()).rejects.toThrow("continue requires a stopped Debuggee");
    const desired = await session.setBreakpoints({
      filePath: "program.ts",
      breakpoints: [{ line: 4, condition: "answer === 42" }],
    });
    expect(desired.desiredBreakpoints).toEqual([
      { filePath: programPath, breakpoints: [{ line: 4, condition: "answer === 42" }] },
    ]);

    const launched = await session.launch({ program: "program.ts" });
    expect(launched.snapshot).toMatchObject({ state: "stopped", stopReason: "entry", threadId: 1 });
    expect(launched.output).toBe("launched\n");
    await expect(session.launch()).rejects.toThrow("launch requires no active Debug Session");

    const stack = await session.stack({ start: 0, count: 1 });
    expect(stack.stackFrames).toEqual([
      expect.objectContaining({
        id: 10,
        name: "main",
        line: 4,
        source: { name: "program.ts", path: programPath },
      }),
    ]);
    expect(stack.totalFrames).toBe(2);

    const frameVariables = await session.variables({ frameId: 10 });
    expect(frameVariables.variableGroups).toEqual([
      {
        scope: expect.objectContaining({ name: "Local", variablesReference: 20 }),
        variables: [
          expect.objectContaining({ name: "answer", value: "42" }),
          expect.objectContaining({ name: "nested", variablesReference: 21 }),
        ],
      },
      {
        scope: expect.objectContaining({ name: "Global", variablesReference: 30, expensive: true }),
      },
    ]);
    expect(frameVariables.variableGroups?.[1]).not.toHaveProperty("variables");
    expect((await session.variables({ variablesReference: 30 })).variables).toEqual([
      expect.objectContaining({ name: "globalThis" }),
    ]);
    expect((await session.evaluate({ expression: "answer" })).evaluation).toMatchObject({
      result: "answer",
      variablesReference: 0,
    });

    for (const step of [() => session.next(), () => session.stepIn(), () => session.stepOut()]) {
      await expect(step()).resolves.toMatchObject({
        snapshot: expect.objectContaining({ state: "stopped", stopReason: "step" }),
      });
    }

    await expect(
      session.setBreakpoints({
        filePath: "program.ts",
        breakpoints: [{ line: 8, condition: "fail" }],
      }),
    ).rejects.toThrow("breakpoint rejected");
    expect(session.status().desiredBreakpoints).toEqual([
      { filePath: programPath, breakpoints: [{ line: 4, condition: "answer === 42" }] },
    ]);

    const stopped = await session.stop();
    expect(stopped.snapshot.state).toBe("terminated");
    expect(Object.hasOwn(stopped.snapshot, "exitCode")).toBe(false);
    await expect(session.stop()).resolves.toMatchObject({
      snapshot: expect.objectContaining({ state: "terminated" }),
    });
  });

  test("execution timeout, cancellation, and steer signal leave the Debuggee running until pause", async () => {
    const { session } = await createSession({ neverStop: true, stopOnEntry: false }, 40);

    expect((await session.launch()).snapshot.state).toBe("running");
    await expect(session.stack()).rejects.toThrow("stack requires a stopped Debuggee");
    expect((await session.pause()).snapshot).toMatchObject({
      state: "stopped",
      stopReason: "pause",
    });

    expect((await session.continue()).snapshot.state).toBe("running");
    await session.pause();

    const cancel = new AbortController();
    setTimeout(() => cancel.abort(), 10);
    expect((await session.continue(cancel.signal)).snapshot.state).toBe("running");
    await session.pause();

    // Pending steer ends the execution wait immediately after sending continue.
    expect((await session.continue(undefined, AbortSignal.abort())).snapshot.state).toBe("running");
    expect((await session.pause()).snapshot.state).toBe("stopped");
    await session.stop();
  });

  test("transitions to terminated on natural exit, unexpected crash, and launch cancellation", async () => {
    const exiting = await createSession({ exitOnContinue: true, stopOnEntry: true });
    await exiting.session.launch();
    const exited = await exiting.session.continue();
    expect(exited.snapshot).toMatchObject({ state: "terminated", exitCode: 0 });
    expect(exited.output).toBe("finished\n");
    expect(exiting.session.status().output).toBe("");
    await exiting.session.shutdown();

    const crashing = await createSession({ crashOnContinue: true, stopOnEntry: true });
    await crashing.session.launch();
    await expect(crashing.session.continue()).resolves.toMatchObject({
      snapshot: { state: "terminated" },
    });

    const controller = new AbortController();
    const cancelled = await createSession({ delayInitializedMs: 200, stopOnEntry: true }, 200, {
      onSnapshotChange: (snapshot) => {
        if (snapshot.state === "launching") controller.abort();
      },
    });
    await expect(cancelled.session.launch({}, controller.signal)).rejects.toThrow(
      "launch was cancelled and cleaned up",
    );
    expect(cancelled.session.status().snapshot.state).toBe("terminated");
  });

  test("handles runInTerminal headlessly and rejects unsupported child Debug Sessions", async () => {
    const debuggeePidPath = join(
      tmpdir(),
      `pi-dap-debuggee-${String(process.pid)}-${String(Date.now())}`,
    );
    const terminal = await createSession({
      stopOnEntry: true,
      runInTerminalArgs: [
        process.execPath,
        "-e",
        "process.stdout.write('terminal-output\\n'); require('node:fs').writeFileSync(process.argv[1], String(process.pid)); setInterval(() => {}, 1000)",
        debuggeePidPath,
      ],
    });

    const launched = await terminal.session.launch();
    let collectedOutput = launched.output;
    await waitFor(async () => {
      try {
        const pidText = await readFile(debuggeePidPath, "utf8");
        collectedOutput += terminal.session.status().output;
        return pidText.length > 0;
      } catch {
        return false;
      }
    });
    const debuggeePid = Number(await readFile(debuggeePidPath, "utf8"));
    expect(collectedOutput).toContain("terminal-output\n");
    expect(isProcessAlive(debuggeePid)).toBe(true);
    await terminal.session.stop();
    await waitFor(() => !isProcessAlive(debuggeePid));
    await rm(debuggeePidPath, { force: true });

    const childSession = await createSession({ requestStartDebugging: true });
    await expect(childSession.session.launch()).rejects.toThrow("startDebugging rejected");
    const terminated = childSession.session.status();
    expect(terminated.snapshot.state).toBe("terminated");
    expect(terminated.rejectedChildSessions).toEqual([
      expect.objectContaining({ type: "pwa-node", name: "child [1]", targetId: "child-1" }),
    ]);
    expect(childSession.session.status().rejectedChildSessions).toBeUndefined();
  });

  test("merges launch arguments over the Launch Profile, with explicit program winning", async () => {
    const { cwd, session } = await createSession({ stopOnEntry: true }, 100);

    const launched = await session.launch({
      program: "program.ts",
      launchArguments: { stopOnEntry: false, neverStop: true, program: "ignored.ts" },
    });
    expect(launched.snapshot.state).toBe("running");
    await session.stop();

    const override = await session.launch({
      program: "program.ts",
      launchArguments: { program: "other.ts" },
    });
    expect(override.stop?.topFrame?.source?.path).toBe(resolve(cwd, "program.ts"));
    await session.stop();
  });
});
