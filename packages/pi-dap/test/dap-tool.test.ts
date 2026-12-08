import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import type {
  AgentToolResult,
  AgentToolUpdateCallback,
  ExtensionToolContext,
} from "@earendil-works/pi-coding-agent";
import { raiseQueuedSteer, settleQueuedSteers } from "@ian-pascoe/pi-utils/queued-steer";
import { afterEach, describe, expect, test, vi } from "vite-plus/test";
import {
  DapSessionError,
  type DapEvaluateInput,
  type DapLaunchInput,
  type DapSessionResult,
  type DapSessionSnapshot,
  type DapSetBreakpointsInput,
  type DapStackInput,
  type DapVariablesInput,
} from "../src/dap-session.js";
import { createDapSessionFiles } from "../src/dap-session-files.js";
import {
  DAP_OPERATIONS,
  type DapOperation,
  type DapToolCallArguments,
  type DapToolRenderDetails,
} from "../src/dap-tool-contract.js";
import { createDapToolDefinitions, type DapToolRuntime } from "../src/dap-tool.js";
import { expectDapToolOutput } from "./dap-tool-output.js";

const temporaryDirectories: string[] = [];
const TOOL_SESSION_ID = "dap-tool-test-session";

type DapToolInput = Omit<DapToolCallArguments, "operation">;

interface ExecutableDapTool {
  readonly name: string;
  // oxlint-disable-next-line anti-slop/no-unknown-parameters -- Mirrors Pi's raw-argument hook, which the tool parses.
  readonly prepareArguments?: (input: unknown) => DapToolInput;
  execute(
    toolCallId: string,
    input: DapToolInput,
    signal: AbortSignal | undefined,
    onUpdate: AgentToolUpdateCallback<DapToolRenderDetails | undefined> | undefined,
    context: ExtensionToolContext,
  ): Promise<AgentToolResult<DapToolRenderDetails | undefined>>;
}

function dapTool(
  getRuntime: () => DapToolRuntime | undefined,
  operation: DapOperation,
): ExecutableDapTool {
  const tool: ExecutableDapTool | undefined = createDapToolDefinitions(getRuntime).find(
    ({ name }) => name === `dap_${operation}`,
  );
  if (tool === undefined) throw new Error(`Missing dap_${operation}`);
  // Every executed result, including state failures and cancelled waits, must satisfy outputSchema.
  return {
    ...tool,
    async execute(toolCallId, input, signal, onUpdate, context) {
      const result = await tool.execute(toolCallId, input, signal, onUpdate, context);
      expectDapToolOutput(operation, result);
      return result;
    },
  };
}

type RecordedDapInput =
  | DapEvaluateInput
  | DapLaunchInput
  | DapSetBreakpointsInput
  | DapStackInput
  | DapVariablesInput;

interface RecordedCall {
  input?: RecordedDapInput;
  readonly name: string;
  signal?: AbortSignal;
  steerSignal?: AbortSignal;
}

class RecordingDapSession {
  readonly calls: RecordedCall[] = [];
  yieldOnSteer = false;
  result: DapSessionResult = {
    snapshot: { state: "idle" },
    output: "",
    discardedOutputBytes: 0,
    desiredBreakpoints: [],
  };

  private async record(
    name: string,
    input?: RecordedDapInput,
    signal?: AbortSignal,
    steerSignal?: AbortSignal,
  ): Promise<DapSessionResult> {
    const call: RecordedCall = { name };
    if (input !== undefined) call.input = input;
    if (signal !== undefined) call.signal = signal;
    if (steerSignal !== undefined) call.steerSignal = steerSignal;
    this.calls.push(call);
    if (this.yieldOnSteer && steerSignal !== undefined) {
      await new Promise<void>((settle) => {
        if (steerSignal.aborted) settle();
        else steerSignal.addEventListener("abort", () => settle(), { once: true });
      });
    }
    return this.result;
  }

  launch(input: DapLaunchInput = {}, signal?: AbortSignal, steerSignal?: AbortSignal) {
    return this.record("launch", input, signal, steerSignal);
  }
  setBreakpoints(input: DapSetBreakpointsInput, signal?: AbortSignal) {
    return this.record("setBreakpoints", input, signal);
  }
  continue(signal?: AbortSignal, steerSignal?: AbortSignal) {
    return this.record("continue", undefined, signal, steerSignal);
  }
  next(signal?: AbortSignal, steerSignal?: AbortSignal) {
    return this.record("next", undefined, signal, steerSignal);
  }
  stepIn(signal?: AbortSignal, steerSignal?: AbortSignal) {
    return this.record("stepIn", undefined, signal, steerSignal);
  }
  stepOut(signal?: AbortSignal, steerSignal?: AbortSignal) {
    return this.record("stepOut", undefined, signal, steerSignal);
  }
  pause(signal?: AbortSignal) {
    return this.record("pause", undefined, signal);
  }
  stack(input: DapStackInput = {}, signal?: AbortSignal) {
    return this.record("stack", input, signal);
  }
  variables(input: DapVariablesInput, signal?: AbortSignal) {
    return this.record("variables", input, signal);
  }
  evaluate(input: DapEvaluateInput, signal?: AbortSignal) {
    return this.record("evaluate", input, signal);
  }
  status(): DapSessionResult {
    this.calls.push({ name: "status" });
    return this.result;
  }
  snapshot(): DapSessionSnapshot {
    return this.result.snapshot;
  }
  stop() {
    return this.record("stop");
  }
}

async function createToolFixture() {
  const cwd = await mkdtemp(resolve(tmpdir(), "pi-dap-tool-"));
  temporaryDirectories.push(cwd);
  const session = new RecordingDapSession();
  const sessionFiles = await createDapSessionFiles(cwd);
  // SAFETY: Tool execution only observes cwd and the session id.
  const context = {
    cwd,
    sessionManager: { getSessionId: () => TOOL_SESSION_ID },
  } as ExtensionToolContext;
  return { context, cwd, runtime: { session, sessionFiles }, session };
}

const stoppedSnapshot = {
  state: "stopped",
  adapterId: "node",
  profileId: "node",
  stopReason: "breakpoint",
  threadId: 1,
} as const;

afterEach(async () => {
  settleQueuedSteers(TOOL_SESSION_ID);
  await Promise.all(
    temporaryDirectories
      .splice(0)
      .map((directory) => rm(directory, { force: true, recursive: true })),
  );
});

describe("DAP tools", () => {
  test("return complete structuredContent while spilling oversized text to a Result Spill file", async () => {
    const fixture = await createToolFixture();
    const longValue = "x".repeat(1_000);
    const output = "line\n".repeat(20_000);
    fixture.session.result = {
      snapshot: stoppedSnapshot,
      output,
      discardedOutputBytes: 4,
      desiredBreakpoints: [],
      variableGroups: [
        {
          scope: { name: "Locals", variablesReference: 5, expensive: false },
          variables: Array.from({ length: 25 }, (_, index) => ({
            name: `value-${index}`,
            value: longValue,
            type: "string",
            evaluateName: `value${index}`,
            variablesReference: 0,
          })),
        },
      ],
    };
    const result = await dapTool(() => fixture.runtime, "variables").execute(
      "variables",
      { frame_id: 1 },
      undefined,
      undefined,
      fixture.context,
    );
    expect(result.structuredContent).toMatchObject({
      state: "stopped",
      output,
      output_discarded_bytes: 4,
      scopes: [
        {
          name: "Locals",
          variables_reference: 5,
          variables: expect.arrayContaining([
            expect.objectContaining({ name: "value-24", value: longValue }),
          ]),
        },
      ],
    });
    expect(result.content[0]).toMatchObject({ text: expect.stringContaining("Result Spill") });
    expect(result.details).toMatchObject({
      output_truncated: true,
      spill_path: expect.any(String),
      presentation: { omitted_count: 6 },
    });
    if (result.details === undefined || "kind" in result.details || !result.details.spill_path) {
      throw new Error("Expected spill_path in tool details");
    }
    expect(await readFile(result.details.spill_path, "utf8")).toContain("value-24");
  });

  test("project operation-specific results and scope desired_breakpoints across all 12 tools", async () => {
    const fixture = await createToolFixture();
    await writeFile(resolve(fixture.cwd, "app.ts"), "");
    fixture.session.result = {
      snapshot: stoppedSnapshot,
      output: "",
      discardedOutputBytes: 0,
      desiredBreakpoints: [
        { filePath: "/w/app.ts", breakpoints: [{ line: 2, condition: "ready" }] },
      ],
      breakpoints: [
        { id: 1, verified: true, line: 2, source: { name: "app.ts", path: "/w/app.ts" } },
      ],
      stackFrames: [{ id: 7, name: "main", line: 3, column: 1, source: { path: "/w/app.ts" } }],
      totalFrames: 9,
      variables: [{ name: "a", value: "1", variablesReference: 0 }],
      evaluation: { result: "2", type: "number", variablesReference: 0 },
    };
    const inputs = {
      launch: {},
      set_breakpoints: { file_path: "app.ts", breakpoints: [{ line: 2, condition: "ready" }] },
      continue: {},
      next: {},
      step_in: {},
      step_out: {},
      pause: {},
      stack: {},
      variables: { variables_reference: 1 },
      evaluate: { expression: "a + 1" },
      status: {},
      stop: {},
    } satisfies Record<DapOperation, DapToolInput>;

    const desiredCarriers: DapOperation[] = [];
    for (const operation of DAP_OPERATIONS) {
      const result = await dapTool(() => fixture.runtime, operation).execute(
        operation,
        inputs[operation],
        undefined,
        undefined,
        fixture.context,
      );
      if (Object.keys(result.structuredContent ?? {}).includes("desired_breakpoints")) {
        desiredCarriers.push(operation);
      }
      if (operation === "stack") {
        expect(result.structuredContent).toMatchObject({
          stack_frames: [{ id: 7, name: "main", line: 3, column: 1, source_path: "/w/app.ts" }],
          total_frames: 9,
        });
      }
      if (operation === "evaluate") {
        expect(result.structuredContent).toMatchObject({
          evaluation: { result: "2", type: "number", variables_reference: 0 },
        });
      }
    }
    expect(desiredCarriers).toEqual(["launch", "set_breakpoints", "status"]);
  });

  test("truncates huge single-line multibyte results cleanly and escapes adapter newlines", async () => {
    const fixture = await createToolFixture();
    fixture.session.result = {
      snapshot: stoppedSnapshot,
      output: "",
      discardedOutputBytes: 0,
      desiredBreakpoints: [],
      evaluation: { result: "é".repeat(100_000), variablesReference: 0 },
    };
    const huge = await dapTool(() => fixture.runtime, "evaluate").execute(
      "huge",
      { expression: "x" },
      undefined,
      undefined,
      fixture.context,
    );
    const hugeText = huge.content[0]?.type === "text" ? huge.content[0].text : "";
    expect(hugeText).toContain("Result Spill");
    expect(hugeText.startsWith("éééé")).toBe(true);
    expect(hugeText).not.toContain("\uFFFD");

    fixture.session.result = {
      snapshot: stoppedSnapshot,
      output: "",
      discardedOutputBytes: 0,
      desiredBreakpoints: [],
      evaluation: { result: "a\n\nDebuggee output:\nb", variablesReference: 0 },
    };
    const escaped = await dapTool(() => fixture.runtime, "evaluate").execute(
      "escaped",
      { expression: "x" },
      undefined,
      undefined,
      fixture.context,
    );
    expect(escaped.content[0]).toMatchObject({ text: "a\\n\\nDebuggee output:\\nb" });
  });

  test("collapses runs of subtle, label, and deemphasized-source stack frames", async () => {
    const fixture = await createToolFixture();
    const deemphasized = {
      line: 1,
      column: 1,
      source: { presentationHint: "deemphasize" },
    } as const;
    fixture.session.result = {
      snapshot: stoppedSnapshot,
      output: "",
      discardedOutputBytes: 0,
      desiredBreakpoints: [],
      stackFrames: [
        { id: 32, name: "fib", line: 5, column: 5, source: { path: "/elsewhere/prog.mjs" } },
        { id: 34, name: "ModuleJob.run", ...deemphasized },
        { id: 35, name: "processTicks", line: 105, column: 5, presentationHint: "subtle" },
        { id: 36, name: "await", line: 0, column: 0, presentationHint: "label" },
        { id: 37, name: "main", line: 12, column: 16 },
        { id: 40, name: "await", line: 0, column: 0, presentationHint: "label" },
        { id: 41, name: "user", line: 3, column: 1 },
        { id: 50, name: "x", ...deemphasized },
        { id: 52, name: "y", ...deemphasized },
        { id: 51, name: "z", ...deemphasized },
      ],
      totalFrames: 40,
    };
    const result = await dapTool(() => fixture.runtime, "stack").execute(
      "stack",
      {},
      undefined,
      undefined,
      fixture.context,
    );
    const text = result.content[0]?.type === "text" ? result.content[0].text : "";
    expect(text).toContain("… 3 deemphasized frames (ids 34–36)");
    expect(text).toContain("frame 40: await");
    expect(text).toContain("… 3 deemphasized frames (ids 50, 52, 51)");
  });

  test("distinguishes Steer Yield from cancellation, and lets dap_pause ignore a pending steer", async () => {
    const fixture = await createToolFixture();
    fixture.session.result = {
      snapshot: { state: "running", adapterId: "node", profileId: "node" },
      output: "",
      discardedOutputBytes: 0,
      desiredBreakpoints: [],
    };
    fixture.session.yieldOnSteer = true;

    const controller = new AbortController();
    const execution = dapTool(() => fixture.runtime, "continue").execute(
      "steered",
      {},
      controller.signal,
      undefined,
      fixture.context,
    );
    await vi.waitFor(() => expect(fixture.session.calls).toHaveLength(1));
    raiseQueuedSteer(TOOL_SESSION_ID);
    const steered = await execution;
    expect(controller.signal.aborted).toBe(false);
    expect(steered.structuredContent).toMatchObject({
      state: "running",
      execution_wait_steered: true,
    });
    expect(steered.structuredContent).not.toHaveProperty("execution_wait_cancelled");

    // dap_pause ignores the still-pending steer and does not receive a steerSignal.
    fixture.session.result = { ...fixture.session.result, snapshot: stoppedSnapshot };
    const paused = await dapTool(() => fixture.runtime, "pause").execute(
      "pause",
      {},
      undefined,
      undefined,
      fixture.context,
    );
    expect(fixture.session.calls.at(-1)?.steerSignal).toBeUndefined();
    expect(paused.structuredContent).not.toHaveProperty("execution_wait_steered");

    // Aborting the tool signal marks execution_wait_cancelled instead.
    settleQueuedSteers(TOOL_SESSION_ID);
    fixture.session.yieldOnSteer = false;
    fixture.session.result = {
      ...fixture.session.result,
      snapshot: { state: "running", adapterId: "node", profileId: "node" },
    };
    controller.abort();
    const cancelled = await dapTool(() => fixture.runtime, "continue").execute(
      "cancelled",
      {},
      controller.signal,
      undefined,
      fixture.context,
    );
    expect(cancelled.structuredContent).toMatchObject({
      state: "running",
      execution_wait_cancelled: true,
    });
  });

  test("rejects invalid arguments before runtime dispatch, including variables selector exclusivity", async () => {
    const fixture = await createToolFixture();
    const getRuntime = vi.fn(() => fixture.runtime);
    const cases: readonly [DapOperation, DapToolInput][] = [
      ["variables", { frame_id: 0, variables_reference: 1 }],
      ["variables", {}],
      ["status", { expression: "x" }],
    ];
    for (const [operation, input] of cases) {
      const tool = dapTool(getRuntime, operation);
      expect(() => tool.prepareArguments?.(input)).toThrow("Pi DAP: invalid tool arguments");
      await expect(
        tool.execute("invalid", input, undefined, undefined, fixture.context),
      ).rejects.toThrow("Pi DAP: invalid tool arguments");
    }
    expect(getRuntime).not.toHaveBeenCalled();
    expect(fixture.session.calls).toEqual([]);
  });

  test("reports a Debug Session state failure as isError with current state and without draining output", async () => {
    const fixture = await createToolFixture();
    fixture.session.result = {
      snapshot: {
        state: "terminated",
        adapterId: "node",
        profileId: "node",
        exitCode: 3,
        terminationReason: "exited",
      },
      output: "unread",
      discardedOutputBytes: 0,
      desiredBreakpoints: [],
    };
    vi.spyOn(fixture.session, "stack").mockRejectedValueOnce(
      new DapSessionError("state", "stack requires a stopped Debuggee"),
    );

    const result = await dapTool(() => fixture.runtime, "stack").execute(
      "state",
      {},
      undefined,
      undefined,
      fixture.context,
    );

    expect(result.isError).toBe(true);
    expect(result.structuredContent).toEqual({
      state: "terminated",
      adapter_id: "node",
      profile_id: "node",
      exit_code: 3,
      termination_reason: "exited",
      error: "Pi DAP: DAP Session: stack requires a stopped Debuggee",
    });
    expect(fixture.session.calls.map(({ name }) => name)).not.toContain("status");
  });
});
