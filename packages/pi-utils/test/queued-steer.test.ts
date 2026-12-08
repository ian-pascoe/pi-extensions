import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { expect, test, vi } from "vite-plus/test";
import {
  hasQueuedSteer,
  onQueuedSteer,
  raiseQueuedSteer,
  settleQueuedSteers,
  trackQueuedSteers,
  watchQueuedSteer,
} from "../src/queued-steer.js";

type TestEvent =
  | { readonly type: "input"; readonly streamingBehavior?: "steer" | "followUp" }
  | { readonly type: "turn_start" }
  | { readonly type: "agent_end" };
type Handler = (event: TestEvent, context: ExtensionContext) => void;

class RecordingPi {
  private readonly handlers = new Map<string, Handler[]>();
  readonly pi: ExtensionAPI;

  constructor() {
    const on = (name: string, handler: Handler) => {
      this.handlers.set(name, [...(this.handlers.get(name) ?? []), handler]);
    };
    const proxy = new Proxy(
      {},
      { get: (_target, property) => (property === "on" ? on : undefined) },
    );
    // SAFETY: trackQueuedSteers only calls `on`, which the proxy answers.
    this.pi = proxy as ExtensionAPI;
  }

  emit(event: TestEvent, sessionId: string): void {
    const fields = { sessionManager: { getSessionId: () => sessionId } };
    // SAFETY: the handlers read only `sessionManager.getSessionId()`.
    const context = fields as ExtensionContext;
    for (const handler of this.handlers.get(event.type) ?? []) handler(event, context);
  }

  count(): number {
    return [...this.handlers.values()].reduce((total, list) => total + list.length, 0);
  }
}

test("raise/settle transitions notify once and abort pending or late watches", () => {
  let calls = 0;
  const unsubscribe = onQueuedSteer("steer-a", () => {
    calls += 1;
  });
  const live = watchQueuedSteer("steer-a");
  const disposed = watchQueuedSteer("steer-a");
  disposed.dispose();

  raiseQueuedSteer("steer-a");
  raiseQueuedSteer("steer-a");
  expect(hasQueuedSteer("steer-a")).toBe(true);
  expect(calls).toBe(1);
  expect(live.signal.aborted).toBe(true);
  expect(disposed.signal.aborted).toBe(false);

  const late = watchQueuedSteer("steer-a");
  expect(late.signal.aborted).toBe(true);

  live.dispose();
  late.dispose();
  unsubscribe();
  settleQueuedSteers("steer-a");
  expect(hasQueuedSteer("steer-a")).toBe(false);
});

test("tracking is idempotent, raises on steers only, and settles at turn_start and agent_end", () => {
  const recorder = new RecordingPi();
  trackQueuedSteers(recorder.pi);
  trackQueuedSteers(recorder.pi);
  expect(recorder.count()).toBe(3);

  recorder.emit({ type: "input", streamingBehavior: "followUp" }, "steer-e");
  expect(hasQueuedSteer("steer-e")).toBe(false);

  recorder.emit({ type: "input", streamingBehavior: "steer" }, "steer-e");
  expect(hasQueuedSteer("steer-e")).toBe(true);
  recorder.emit({ type: "turn_start" }, "steer-e");
  expect(hasQueuedSteer("steer-e")).toBe(false);

  recorder.emit({ type: "input", streamingBehavior: "steer" }, "steer-e");
  recorder.emit({ type: "agent_end" }, "steer-e");
  expect(hasQueuedSteer("steer-e")).toBe(false);
});

test("every copy of the module shares one signal through globalThis", async () => {
  vi.resetModules();
  const copy = await import("../src/queued-steer.js");
  raiseQueuedSteer("steer-f");
  expect(copy.hasQueuedSteer("steer-f")).toBe(true);
  copy.settleQueuedSteers("steer-f");
  expect(hasQueuedSteer("steer-f")).toBe(false);
});
