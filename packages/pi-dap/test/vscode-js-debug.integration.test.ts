import { execFile } from "node:child_process";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, resolve } from "node:path";
import { promisify } from "node:util";
import type { ExtensionToolContext } from "@earendil-works/pi-coding-agent";
import { afterEach, expect, test } from "vite-plus/test";
import { DapSession } from "../src/dap-session.js";
import { createDapSessionFiles, type DapSessionFiles } from "../src/dap-session-files.js";
import { createDapToolDefinitions } from "../src/dap-tool.js";
import type { ResolvedDapSettings } from "../src/pi-dap-settings.js";

const temporaryDirectories: string[] = [];
const sessionFileStores: DapSessionFiles[] = [];
const openSessions: DapSession[] = [];
const execFileText = promisify(execFile);

const ADAPTER_PATH = resolve(
  import.meta.dirname,
  "../../../tools/pi-dap-vscode-js-debug/js-debug/src/dapDebugServer.js",
);
const VITEST_CLI = resolve(
  dirname(createRequire(import.meta.url).resolve("vitest/package.json")),
  "vitest.mjs",
);
/** A child left paused would hold an operation this long and then report the Debuggee running. */
const CHILD_SESSION_EXECUTION_MS = 20_000;

interface RunningProcess {
  id: number;
  parentId: number;
  commandLine: string;
}

async function runningProcesses(): Promise<ReadonlyArray<RunningProcess>> {
  if (process.platform !== "linux") {
    const { stdout } = await execFileText("ps", ["-A", "-ww", "-o", "pid=,ppid=,command="], {
      maxBuffer: 16 * 1024 * 1024,
    });
    return stdout.split("\n").flatMap((line) => {
      const match = /^\s*(\d+)\s+(\d+)\s(.*)$/u.exec(line);
      return match
        ? [{ id: Number(match[1]), parentId: Number(match[2]), commandLine: match[3] ?? "" }]
        : [];
    });
  }
  const found: RunningProcess[] = [];
  for (const entry of await readdir("/proc", { withFileTypes: true })) {
    if (!entry.isDirectory() || !/^\d+$/.test(entry.name)) continue;
    try {
      const commandLine = (await readFile(`/proc/${entry.name}/cmdline`)).toString("utf8");
      const stat = await readFile(`/proc/${entry.name}/stat`, "utf8");
      const parentId = Number(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[1]);
      found.push({ id: Number(entry.name), parentId, commandLine });
    } catch {
      // Processes can exit while /proc is scanned.
    }
  }
  return found;
}

async function processIdsContaining(fragment: string): Promise<ReadonlySet<number>> {
  return new Set(
    (await runningProcesses())
      .filter(({ commandLine }) => commandLine.includes(fragment))
      .map(({ id }) => id),
  );
}

async function debuggeeProcessIds(
  adapterProcesses: ReadonlySet<number>,
  programName: string,
): Promise<ReadonlySet<number>> {
  const processes = await runningProcesses();
  const parents = new Map(processes.map(({ id, parentId }) => [id, parentId]));
  const descendsFromAdapter = (processId: number): boolean => {
    const seen = new Set<number>();
    for (let ancestor = parents.get(processId); ancestor !== undefined && ancestor > 1;) {
      if (adapterProcesses.has(ancestor)) return true;
      if (seen.has(ancestor)) return false;
      seen.add(ancestor);
      ancestor = parents.get(ancestor);
    }
    return false;
  };
  const processIds = new Set<number>();
  for (const { id, commandLine } of processes) {
    if (commandLine.includes(programName) && descendsFromAdapter(id)) processIds.add(id);
  }
  return processIds;
}

async function waitForProcessesToExit(processIds: ReadonlySet<number>): Promise<void> {
  const deadline = Date.now() + 5_000;
  while (Date.now() < deadline) {
    const remaining = [...processIds].filter((processId) => {
      try {
        process.kill(processId, 0);
        return true;
      } catch {
        return false;
      }
    });
    if (remaining.length === 0) return;
    await new Promise((resolveWait) => setTimeout(resolveWait, 25));
  }
  throw new Error(`Pi DAP integration: processes did not exit: ${[...processIds].join(", ")}`);
}

function jsDebugSettings(
  profileArguments: Record<string, string | boolean>,
  executionMs = 10_000,
): ResolvedDapSettings {
  return {
    adapters: new Map([
      [
        "node",
        {
          id: "node",
          command: process.execPath,
          args: [ADAPTER_PATH, "$PORT", "127.0.0.1"],
          environment: { ...process.env, PI_DAP_SUPPORTED_ADAPTER_TEST: "1" },
          transport: { type: "tcp", host: "127.0.0.1", port: 0 },
        },
      ],
    ]),
    profiles: new Map([["node", { id: "node", adapterId: "node", arguments: profileArguments }]]),
    timeouts: { startupMs: 10_000, requestMs: 10_000, executionMs, shutdownMs: 3_000 },
    warnings: [],
  };
}

async function createRealSession(
  profileArguments: Record<string, string | boolean>,
  executionMs = 10_000,
) {
  const projectDirectory = await mkdtemp(resolve(tmpdir(), "pi-dap-js-debug-project-"));
  const piSessionDirectory = await mkdtemp(resolve(tmpdir(), "pi-dap-js-debug-session-"));
  temporaryDirectories.push(projectDirectory, piSessionDirectory);
  const files = await createDapSessionFiles(piSessionDirectory);
  sessionFileStores.push(files);
  const session = new DapSession({
    cwd: projectDirectory,
    settings: jsDebugSettings(profileArguments, executionMs),
    sessionFiles: files,
  });
  openSessions.push(session);
  return { files, projectDirectory, session };
}

afterEach(async () => {
  await Promise.all(openSessions.splice(0).map((session) => session.shutdown()));
  await Promise.all(sessionFileStores.splice(0).map((files) => files.close()));
  await Promise.all(
    temporaryDirectories
      .splice(0)
      .map((directory) => rm(directory, { force: true, recursive: true })),
  );
});

// Real vscode-js-debug process: verifies real TypeScript launch, inspection, and process cleanup.
test("debugs TypeScript through real vscode-js-debug and cleans up both exit paths", async () => {
  const { files, projectDirectory, session } = await createRealSession({
    type: "pwa-node",
    request: "launch",
    name: "Pi DAP Supported Adapter test",
    console: "internalConsole",
    stopOnEntry: true,
  });
  const programPath = resolve(projectDirectory, "program.ts");
  await writeFile(
    programPath,
    [
      "const base: number = 41;",
      "const answer: number = base + 1;",
      "console.log(`answer=${answer}`);",
    ].join("\n"),
  );

  const baselineAdapterProcesses = await processIdsContaining(ADAPTER_PATH);
  await session.setBreakpoints({ filePath: programPath, breakpoints: [{ line: 3 }] });

  const launch = await session.launch({
    profile: "node",
    program: programPath,
    cwd: projectDirectory,
  });
  expect(launch.snapshot).toMatchObject({ state: "stopped", stopReason: "entry" });

  const breakpointStop = await session.continue();
  expect(breakpointStop.snapshot).toMatchObject({ state: "stopped", stopReason: "breakpoint" });
  expect(breakpointStop.stop?.topFrame).toMatchObject({ line: 3, source: { path: programPath } });

  const stack = await session.stack();
  const topFrameId = stack.stackFrames?.at(0)?.id ?? -1;
  const toolDefinitions = createDapToolDefinitions(() => ({ session, sessionFiles: files }));
  // SAFETY: Tool execution only reads cwd from its context.
  const toolContext = { cwd: projectDirectory } as ExtensionToolContext;
  const stackResult = await toolDefinitions
    .find(({ name }) => name === "dap_stack")
    ?.execute("stack", {}, undefined, undefined, toolContext);
  const stackText = stackResult?.content
    .map((item) => (item.type === "text" ? item.text : ""))
    .join("");
  expect(stackText).toMatch(/deemphasized frames/u);

  const variablesResult = await toolDefinitions
    .find(({ name }) => name === "dap_variables")
    ?.execute("variables", { frame_id: topFrameId }, undefined, undefined, toolContext);
  const variablesText = variablesResult?.content
    .map((item) => (item.type === "text" ? item.text : ""))
    .join("");
  expect(variablesText).toMatch(/answer(: number)? = 42/u);
  expect(variablesText).toContain("expensive, not expanded");

  expect((await session.evaluate({ expression: "answer" })).evaluation?.result).toBe("42");
  await expect(session.evaluate({ expression: "undefinedName" })).rejects.toThrow(
    /undefinedName is not defined/,
  );

  const adapterProcesses = new Set(
    [...(await processIdsContaining(ADAPTER_PATH))].filter(
      (id) => !baselineAdapterProcesses.has(id),
    ),
  );
  const debuggeeProcesses = await debuggeeProcessIds(adapterProcesses, "program.ts");
  expect(adapterProcesses.size).toBeGreaterThan(0);
  expect(debuggeeProcesses.size).toBeGreaterThan(0);

  const continued = await session.continue();
  expect(continued.snapshot).toMatchObject({ state: "terminated", exitCode: 0 });
  expect(continued.output).toContain("answer=42");
  await waitForProcessesToExit(new Set([...adapterProcesses, ...debuggeeProcesses]));

  await session.launch({ profile: "node", program: programPath, cwd: projectDirectory });
  const secondAdapterProcesses = new Set(
    [...(await processIdsContaining(ADAPTER_PATH))].filter(
      (id) => !baselineAdapterProcesses.has(id),
    ),
  );
  const secondDebuggeeProcesses = await debuggeeProcessIds(secondAdapterProcesses, "program.ts");
  await session.stop();
  await waitForProcessesToExit(new Set([...secondAdapterProcesses, ...secondDebuggeeProcesses]));
}, 30_000);

// Real vscode-js-debug process: nested child process spawning early and late worker_threads
// hangs unless late target channels attach properly.
test("debugs worker threads a child process starts, early and late, one stop at a time", async () => {
  const { projectDirectory, session } = await createRealSession(
    {
      type: "pwa-node",
      request: "launch",
      name: "Pi DAP child session test",
      console: "internalConsole",
    },
    CHILD_SESSION_EXECUTION_MS,
  );
  const programPath = resolve(projectDirectory, "program.js");
  const workerPath = resolve(projectDirectory, "worker.js");
  const innerPath = resolve(projectDirectory, "inner.js");
  const markerPath = resolve(projectDirectory, "marker.txt");
  await writeFile(
    programPath,
    [
      "const { fork } = require('node:child_process');",
      "const path = require('node:path');",
      "const child = fork(path.join(__dirname, 'worker.js'), { env: process.env });",
      "child.on('exit', (code) => console.log(`child exited ${code}`));",
    ].join("\n"),
  );
  await writeFile(
    workerPath,
    [
      "const { Worker } = require('node:worker_threads');",
      "const path = require('node:path');",
      "new Worker(path.join(__dirname, 'inner.js'));",
      "setTimeout(() => new Worker(path.join(__dirname, 'inner.js')), 1500);",
    ].join("\n"),
  );
  await writeFile(
    innerPath,
    [
      "const fs = require('node:fs');",
      "fs.appendFileSync(process.env.MARKER_PATH + '.inner', 'x');",
      "debugger;",
    ].join("\n"),
  );
  await session.setBreakpoints({ filePath: workerPath, breakpoints: [{ line: 3 }] });

  const stops = [
    await session.launch({
      profile: "node",
      program: programPath,
      cwd: projectDirectory,
      launchArguments: { env: { MARKER_PATH: markerPath } },
    }),
  ];
  stops.push(await session.continue(), await session.continue());

  const [childStop, ...workerStops] = stops;
  expect(childStop?.snapshot).toMatchObject({ state: "stopped", stopReason: "breakpoint" });
  expect(childStop?.stop?.childSession).toMatch(/^worker\.js \[\d+\]$/u);
  for (const stop of workerStops) {
    expect(stop.snapshot).toMatchObject({ state: "stopped" });
    expect(stop.stop?.childSession).toMatch(/^\[worker \d+\]$/u);
    expect(stop.stop?.topFrame).toMatchObject({ line: 3, source: { path: innerPath } });
  }
  const threadIds = stops.map(({ snapshot }) => ("threadId" in snapshot ? snapshot.threadId : 0));
  expect(new Set(threadIds).size).toBe(3);

  const finished = await session.continue();
  expect(finished.snapshot).toMatchObject({ state: "terminated", exitCode: 0 });
  expect(finished.output).toContain("child exited 0");
  expect(await readFile(`${markerPath}.inner`, "utf8")).toBe("xx");
}, 40_000);

// Real vscode-js-debug + vitest forks pool: verifies breakpoints bind inside forked test workers.
test("vitest run with the forks pool stops at a breakpoint in code a test imports", async () => {
  const { projectDirectory, session } = await createRealSession(
    {
      type: "pwa-node",
      request: "launch",
      name: "Pi DAP vitest test",
      console: "internalConsole",
    },
    CHILD_SESSION_EXECUTION_MS,
  );
  const sourcePath = resolve(projectDirectory, "math.js");
  await writeFile(
    sourcePath,
    ["export function add(a, b) {", "  const sum = a + b;", "  return sum;", "}"].join("\n"),
  );
  await writeFile(
    resolve(projectDirectory, "math.test.js"),
    [
      "import { add } from './math.js';",
      "test('adds', () => {",
      "  expect(add(2, 3)).toBe(5);",
      "});",
    ].join("\n"),
  );
  await session.setBreakpoints({ filePath: sourcePath, breakpoints: [{ line: 3 }] });

  const stopped = await session.launch({
    profile: "node",
    program: VITEST_CLI,
    args: ["run", "--pool=forks", "--globals", "--root", projectDirectory],
    cwd: projectDirectory,
  });

  expect(stopped.snapshot).toMatchObject({ state: "stopped", stopReason: "breakpoint" });
  expect(stopped.stop?.childSession).toMatch(/^forks\.js \[\d+\]$/u);
  expect(stopped.stop?.topFrame).toMatchObject({ line: 3, source: { path: sourcePath } });
  expect((await session.evaluate({ expression: "sum" })).evaluation?.result).toBe("5");
  const finished = await session.continue();
  expect(finished.snapshot).toMatchObject({ state: "terminated", exitCode: 0 });
}, 60_000);
