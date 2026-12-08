import { describe, expect, test } from "vite-plus/test";
import type { IssueListing } from "../src/issue-host.js";
import { RecentIssues } from "../src/recent-issues.js";

const listing = (...numbers: number[]): IssueListing => ({
  ok: true,
  issues: numbers.map((number) => ({
    number,
    title: `Issue ${number}`,
    kind: "issue",
    state: "open",
  })),
});
const failure: IssueListing = { ok: false, reason: "unavailable" };

function deferred<T>() {
  let resolve: (value: T) => void = () => undefined;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

describe("RecentIssues", () => {
  test("caches listings until ttlMs and failures until failureTtlMs", async () => {
    let now = 1_000;
    let loads = 0;
    const cache = new RecentIssues({ now: () => now, ttlMs: 300_000, failureTtlMs: 30_000 });
    const signal = new AbortController().signal;

    const loadOk = async (): Promise<IssueListing> => listing(++loads);
    expect(await cache.get("a", loadOk, signal)).toEqual(listing(1));
    now += 299_999;
    expect(await cache.get("a", loadOk, signal)).toEqual(listing(1));
    now += 1;
    expect(await cache.get("a", loadOk, signal)).toEqual(listing(2));

    let failLoads = 0;
    const loadFail = async (): Promise<IssueListing> => (++failLoads === 1 ? failure : listing(9));
    expect(await cache.get("b", loadFail, signal)).toEqual(failure);
    now += 29_999;
    expect(await cache.get("b", loadFail, signal)).toEqual(failure);
    now += 1;
    expect(await cache.get("b", loadFail, signal)).toEqual(listing(9));
  });

  test("deduplicates concurrent loads and keeps loading when only one waiter aborts", async () => {
    const gate = deferred<IssueListing>();
    const cache = new RecentIssues({ cancelGraceMs: 0 });
    let loads = 0;
    let loadSignal: AbortSignal | undefined;
    const load = (signal: AbortSignal): Promise<IssueListing> => {
      loads++;
      loadSignal = signal;
      return gate.promise;
    };

    const preAborted = new AbortController();
    preAborted.abort();
    expect(await cache.get("a", load, preAborted.signal)).toBeUndefined();
    expect(loads).toBe(0);

    const cancelled = new AbortController();
    const staying = new AbortController();
    const first = cache.get("a", load, cancelled.signal);
    const second = cache.get("a", load, staying.signal);
    cancelled.abort();
    expect(await first).toBeUndefined();
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(loadSignal?.aborted).toBe(false);
    gate.resolve(listing(1));
    expect(await second).toEqual(listing(1));
    expect(loads).toBe(1);
  });

  test("cancels the load once every waiter aborts and does not cache the cancelled result", async () => {
    const cache = new RecentIssues({ cancelGraceMs: 0 });
    const signals: AbortSignal[] = [];
    const load = (signal: AbortSignal): Promise<IssueListing> => {
      signals.push(signal);
      return new Promise((resolve) => {
        signal.addEventListener("abort", () => resolve(failure), { once: true });
      });
    };
    const leaving = new AbortController();
    const pending = cache.get("a", load, leaving.signal);
    leaving.abort();
    expect(await pending).toBeUndefined();
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(signals[0]?.aborted).toBe(true);
    expect(await cache.get("a", async () => listing(9), new AbortController().signal)).toEqual(
      listing(9),
    );
  });
});
