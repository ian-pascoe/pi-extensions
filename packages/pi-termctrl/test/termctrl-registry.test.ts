import { afterEach, describe, expect, test, vi } from "vite-plus/test";
import {
  REGISTRY_KEY,
  TermctrlRegistry,
  type BackgroundJobChild,
  type ExitNotice,
} from "../src/termctrl-registry.js";
import { FakeDriverFactory } from "./fake-driver.js";

const viewport = { cols: 80, rows: 24 };

class FakeJob implements BackgroundJobChild {
  stopped = false;
  logRemoved = false;
  output = "";
  constructor(
    readonly logPath: string,
    private readonly onStop: () => void,
  ) {}
  stop(): void {
    this.stopped = true;
    queueMicrotask(this.onStop);
  }
  tail(): string {
    return this.output;
  }
  async removeLog(): Promise<void> {
    this.logRemoved = true;
  }
}

function createHarness() {
  const drivers = new FakeDriverFactory();
  const registry = TermctrlRegistry.acquire({ createDriver: drivers.create, pollIntervalMs: 5 });
  return { drivers, registry };
}

function startTerm(registry: TermctrlRegistry, owner: string, command: string, notify = true) {
  return registry.startTerminal(owner, {
    command: ["/bin/sh", "-c", command],
    displayCommand: command,
    cwd: "/tmp",
    viewport,
    notify,
  });
}

function startJob(registry: TermctrlRegistry, owner: string, command = "sleep 100") {
  let job: FakeJob | undefined;
  const entry = registry.createJob(owner, command, (id) => {
    job = new FakeJob(`/tmp/pi-termctrl/${id}.log`, () =>
      registry.jobExited(id, { code: null, signal: "SIGKILL" }),
    );
    return job;
  });
  if (job === undefined) throw new Error("job factory did not run");
  return { entry, job };
}

function collect(registry: TermctrlRegistry, owner: string) {
  const batches: ExitNotice[][] = [];
  registry.bindOwner(owner, (notices) => {
    batches.push([...notices]);
    return true;
  });
  return batches;
}

const nextTick = () => new Promise((resolve) => setImmediate(resolve));

async function waitFor(condition: () => boolean, timeoutMs = 1_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error("condition was not met in time");
    await new Promise((resolve) => setTimeout(resolve, 2));
  }
}

afterEach(async () => {
  vi.useRealTimers();
  await TermctrlRegistry.teardownForTests();
  expect(Object.getOwnPropertySymbols(globalThis)).not.toContain(REGISTRY_KEY);
});

describe("TermctrlRegistry", () => {
  test("isolates entries by owner and shuts down only that owner's entries, logs, and notices", async () => {
    const { drivers, registry } = createHarness();
    const childNotices = collect(registry, "child");
    const rootTerm = await startTerm(registry, "root", "python3");
    const { entry: childJob, job } = startJob(registry, "child");
    const { entry: exitedChild, job: exitedJob } = startJob(registry, "child");
    registry.jobExited(exitedChild.id, { code: 0, signal: null });

    expect(registry.find("root", rootTerm.id)).toBe(rootTerm);
    expect(registry.find("child", rootTerm.id)).toBeUndefined();
    expect(registry.find("root", childJob.id)).toBeUndefined();

    const shutdown = registry.shutdownOwner("child");
    registry.jobExited(childJob.id, { code: null, signal: "SIGKILL" });
    await shutdown;
    await nextTick();

    expect(job.stopped).toBe(true);
    expect(job.logRemoved).toBe(true);
    expect(exitedJob.logRemoved).toBe(true);
    expect(childNotices).toEqual([]);
    expect(drivers.terminal(0).stopCalls).toBe(0);
    expect(registry.entries().map(({ id }) => id)).toEqual(["t1"]);
    expect(rootTerm.state).toBe("running");
  });

  test("survives a reload with a fresh module instance and keeps ids monotonic", async () => {
    const { drivers, registry } = createHarness();
    await startTerm(registry, "root", "top");
    startJob(registry, "root");

    vi.resetModules();
    const fresh: typeof import("../src/termctrl-registry.js") =
      await import("../src/termctrl-registry.js");
    expect(fresh.TermctrlRegistry).not.toBe(TermctrlRegistry);
    const reloaded = fresh.TermctrlRegistry.acquire({
      createDriver: drivers.create,
      pollIntervalMs: 5,
    });

    expect(reloaded.entries().map(({ id, state }) => [id, state])).toEqual([
      ["t1", "running"],
      ["b1", "running"],
    ]);
    const second = await startTerm(reloaded, "root", "vim");
    expect([second.id, startJob(reloaded, "root").entry.id]).toEqual(["t2", "b2"]);
    expect(drivers.drivers).toHaveLength(1);
  });

  test("queues notifications while unbound, defers when rejected, and drops seen exits on flush", async () => {
    const { registry } = createHarness();
    const stale = collect(registry, "root");
    const { entry: unboundJob, job } = startJob(registry, "root", "make build");
    job.output = "compiled\n";

    registry.unbindOwner("root");
    registry.jobExited(unboundJob.id, { code: 0, signal: null });
    await nextTick();
    expect(stale).toEqual([]);

    let ready = false;
    const delivered: string[][] = [];
    registry.bindOwner("root", (notices) => {
      if (!ready) return false;
      delivered.push(notices.map(({ id }) => id));
      return true;
    });
    const second = startJob(registry, "root", "make test").entry;
    registry.jobExited(second.id, { code: 1, signal: null });
    await nextTick();
    expect(delivered).toEqual([]);

    registry.markSeen(unboundJob.id);
    ready = true;
    registry.flush();
    expect(delivered).toEqual([["b2"]]);
    registry.flush();
    expect(delivered).toEqual([["b2"]]);
  });

  test("suppresses exits the agent already saw, stopped, or opted out of", async () => {
    const { registry } = createHarness();
    const batches = collect(registry, "root");
    const seen = startJob(registry, "root");
    const stopped = startJob(registry, "root");
    const quiet = await startTerm(registry, "root", "true", false);

    registry.jobExited(seen.entry.id, { code: 0, signal: null });
    registry.markSeen(seen.entry.id);
    const stopping = registry.stop("root", stopped.entry.id);
    registry.jobExited(stopped.entry.id, { code: null, signal: "SIGKILL" });
    await stopping;
    registry.terminalExited(quiet.id, { code: 0, signal: null }, "", false, null);
    await nextTick();
    await nextTick();

    expect(batches).toEqual([]);
    expect(stopped.job.stopped).toBe(true);
    expect(stopped.job.logRemoved).toBe(true);
    expect(registry.find("root", stopped.entry.id)).toBeUndefined();
  });

  test("enforces the 16-entry cap and frees a slot once an entry exits", async () => {
    const { registry } = createHarness();
    for (let index = 0; index < 15; index++) startJob(registry, "other");
    await startTerm(registry, "root", "htop");

    expect(() => startJob(registry, "root", "sleep 1")).toThrow("16 Terminals and Background jobs");
    await expect(startTerm(registry, "root", "less")).rejects.toThrow("t1 (Terminal) htop");

    registry.jobExited("b1", { code: 0, signal: null });
    expect(startJob(registry, "root").entry.id).toBe("b16");
  });

  test("marks every Terminal exited when the driver dies and starts a new driver next time", async () => {
    const { drivers, registry } = createHarness();
    const batches = collect(registry, "root");
    await startTerm(registry, "root", "a");
    await startTerm(registry, "root", "b");
    drivers.latest.die();

    await waitFor(() => batches.flat().length === 2);
    expect(registry.entries().map(({ state }) => state)).toEqual(["exited", "exited"]);
    expect(batches.flat().map(({ exit }) => exit)).toEqual([
      { code: null, signal: "termctrl driver exited" },
      { code: null, signal: "termctrl driver exited" },
    ]);

    const replacement = await startTerm(registry, "root", "c");
    expect(replacement.id).toBe("t3");
    expect(drivers.drivers).toHaveLength(2);
  });

  test("escalates to SIGKILL when termctrl does not stop a Terminal within 3 s", async () => {
    const { drivers, registry } = createHarness();
    await startTerm(registry, "root", "stubborn");
    const terminal = drivers.terminal(0);
    terminal.hangOnStop = true;
    terminal.screen = "still here";

    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const stopping = registry.stop("root", "t1");
    await vi.advanceTimersByTimeAsync(2_999);
    expect(terminal.killed).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    const stopped = await stopping;

    expect(terminal.killed).toBe(true);
    expect(stopped).toMatchObject({ id: "t1", state: "exited", finalScreen: "still here" });
    expect(registry.find("root", "t1")).toBeUndefined();
  });
});
