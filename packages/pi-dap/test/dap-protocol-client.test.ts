import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import fc from "fast-check";
import { afterEach, describe, expect, test, vi } from "vite-plus/test";
import {
  DapProtocolClient,
  DapProtocolClientError,
  type DapProtocolClientOptions,
  type DapProtocolTransport,
} from "../src/dap-protocol-client.js";

const fixturePath = resolve(import.meta.dirname, "fixtures/fake-dap-adapter.mjs");
const temporaryDirectories: string[] = [];
const clients: DapProtocolClient[] = [];

async function createClient(
  overrides: Partial<DapProtocolClientOptions> = {},
): Promise<DapProtocolClient> {
  const directory = await mkdtemp(resolve(tmpdir(), "pi-dap-protocol-"));
  temporaryDirectories.push(directory);
  const client = await DapProtocolClient.start({
    adapterId: "fixture",
    cwd: directory,
    command: process.execPath,
    args: [fixturePath],
    environment: {},
    transport: "stdio",
    timeouts: { startupMs: 5_000, requestMs: 5_000, shutdownMs: 500 },
    stderrPath: resolve(directory, "adapter.stderr.log"),
    ...overrides,
  });
  clients.push(client);
  return client;
}

function tcpTransport(port = 0): DapProtocolTransport {
  return { type: "tcp", host: "127.0.0.1", port };
}

function processExists(pid: number | undefined): boolean {
  if (pid === undefined) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

afterEach(async () => {
  await Promise.allSettled(clients.splice(0).map((client) => client.shutdown()));
  await Promise.all(
    temporaryDirectories
      .splice(0)
      .map((directory) => rm(directory, { recursive: true, force: true })),
  );
});

describe("DapProtocolClient", () => {
  test("correlates successful and failed responses over stdio", async () => {
    const client = await createClient();

    await expect(client.request("echo", { value: 42 })).resolves.toEqual({ value: 42 });
    await expect(client.request("fail")).rejects.toMatchObject({
      kind: "request",
      message: expect.stringContaining("fixture failure"),
    });
    await expect(client.request("echo", { afterFailure: true })).resolves.toEqual({
      afterFailure: true,
    });
  });

  test("parses coalesced event and response frames", async () => {
    const client = await createClient();
    const event = client.waitForEvent("fixture");

    await expect(client.request("coalesced")).resolves.toEqual({ coalesced: true });
    await expect(event).resolves.toMatchObject({ event: "fixture", body: { coalesced: true } });
  });

  test("parses response frames across arbitrary chunk boundaries", async () => {
    const client = await createClient();

    await fc.assert(
      fc.asyncProperty(
        fc.array(fc.integer({ min: 1, max: 32 }), { minLength: 1, maxLength: 12 }),
        fc.integer(),
        async (chunks, value) => {
          await expect(client.request("fragment", { chunks, value })).resolves.toEqual({ value });
        },
      ),
      { numRuns: 15 },
    );
  });

  test.each([
    ["malformed-header", "malformed"],
    ["invalid-envelope", "invalid protocol envelope"],
    ["oversize", "8 MiB"],
  ])("rejects %s input before it enters session logic", async (mode, message) => {
    const client = await createClient({ environment: { FAKE_MODE: mode } });

    await expect(client.request("echo", {})).rejects.toMatchObject({
      kind: "protocol",
      message: expect.stringContaining(message),
    });
  });

  test("recovers the live client after request timeout and request or event cancellation", async () => {
    const client = await createClient({
      timeouts: { startupMs: 5_000, requestMs: 30, shutdownMs: 500 },
    });

    await expect(client.request("hang")).rejects.toMatchObject({ kind: "timeout" });

    const requestController = new AbortController();
    const pendingRequest = client.request(
      "hang",
      {},
      { signal: requestController.signal, timeoutMs: 5_000 },
    );
    requestController.abort();
    await expect(pendingRequest).rejects.toMatchObject({ kind: "cancelled" });

    const eventController = new AbortController();
    const pendingEvent = client.waitForEvent("never", { signal: eventController.signal });
    eventController.abort();
    await expect(pendingEvent).rejects.toMatchObject({ kind: "cancelled" });

    await expect(client.request("echo", { recovered: true }, { timeoutMs: 500 })).resolves.toEqual({
      recovered: true,
    });
  });

  test("handles and rejects reverse requests through the configured callback", async () => {
    const client = await createClient({
      onReverseRequest: (request) =>
        request.command === "runInTerminal"
          ? { success: true, body: { processId: 1234 } }
          : { success: false, message: "child Debug Sessions are unsupported" },
    });

    await expect(client.request("reverse", { command: "runInTerminal" })).resolves.toEqual({
      reverseSuccess: true,
      reverseBody: { processId: 1234 },
    });
    await expect(client.request("reverse", { command: "startDebugging" })).resolves.toEqual({
      reverseSuccess: false,
      reverseMessage: "child Debug Sessions are unsupported",
    });
  });

  test("substitutes dynamic TCP $PORT, filters env, and retries until the adapter listens", async () => {
    process.env.DAP_FIXTURE_INHERITED = "inherited";
    process.env.DAP_FIXTURE_REMOVED = "remove-me";
    try {
      const client = await createClient({
        args: [fixturePath, "--tcp", "$PORT", "port=$PORT/$PORT"],
        environment: { DAP_FIXTURE_REMOVED: null, FAKE_LISTEN_DELAY_MS: "50" },
        transport: tcpTransport(),
      });

      const result = await client.request("inspect");

      expect(client.selectedPort).toBeGreaterThan(0);
      expect(result).toMatchObject({
        argv: expect.arrayContaining([
          `port=${String(client.selectedPort)}/${String(client.selectedPort)}`,
        ]),
        port: String(client.selectedPort),
        inherited: "inherited",
      });
      expect(result).not.toHaveProperty("removed");
    } finally {
      delete process.env.DAP_FIXTURE_INHERITED;
      delete process.env.DAP_FIXTURE_REMOVED;
    }
  });

  test("rejects in-flight requests and event waiters on unexpected exit and captures stderr", async () => {
    const client = await createClient();
    const event = client.waitForEvent("never", { timeoutMs: 5_000 });

    const error = await client.request("crash").catch((cause: unknown) => cause);

    expect(error).toBeInstanceOf(DapProtocolClientError);
    expect(error).toMatchObject({ kind: expect.stringMatching(/exit|transport/) });
    await expect(event).rejects.toMatchObject({
      kind: expect.stringMatching(/exit|transport/),
    });
    await expect
      .poll(() => readFile(client.stderrPath, "utf8"), { timeout: 10_000 })
      .toContain("fixture adapter crashed");
  });

  test("awaits graceful DAP shutdown and forces an uncooperative adapter down within shutdownMs", async () => {
    const graceful = await createClient();
    const gracefulPid = graceful.adapterPid;
    await graceful.shutdown();
    await expect.poll(() => processExists(gracefulPid), { timeout: 10_000 }).toBe(false);

    const stubborn = await createClient({
      environment: { FAKE_IGNORE_SHUTDOWN: "1", FAKE_IGNORE_SIGTERM: "1" },
      timeouts: { startupMs: 5_000, requestMs: 25, shutdownMs: 250 },
    });
    const stubbornPid = stubborn.adapterPid;
    // A response guarantees the fixture installed its SIGTERM handler before shutdown starts.
    await stubborn.request("echo", { value: "ready" }, { timeoutMs: 10_000 });
    const realSetTimeout = globalThis.setTimeout;
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    try {
      const startedAt = Date.now();
      let settled = false;
      const shutdown = stubborn.shutdown().finally(() => {
        settled = true;
      });
      while (!settled) {
        if (vi.getTimerCount() > 0) await vi.advanceTimersByTimeAsync(1);
        else await new Promise((resolveDelay) => realSetTimeout(resolveDelay, 1));
      }
      await shutdown;
      expect(Date.now() - startedAt).toBeLessThanOrEqual(250);
    } finally {
      vi.useRealTimers();
    }

    await expect.poll(() => processExists(stubbornPid), { timeout: 10_000 }).toBe(false);
  });
});
