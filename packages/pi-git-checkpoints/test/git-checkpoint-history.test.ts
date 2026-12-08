import type { AssistantMessage, ToolResultMessage } from "@earendil-works/pi-ai";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { createHash } from "node:crypto";
import { describe, expect, test } from "vite-plus/test";
import {
  GIT_CHECKPOINT_MODEL_STEP_END_ENTRY_TYPE,
  GIT_CHECKPOINT_MODEL_STEP_START_ENTRY_TYPE,
  GIT_CHECKPOINT_UNDO_ENTRY_TYPE,
  gitCheckpointIgnoredPathsAt,
  planGitCheckpointNavigation,
  replayGitCheckpointHistory,
  replayGitCheckpointUndo,
  type GitCheckpointHistoryIdentity,
  type GitCheckpointUndoEntryPayload,
  type ModelStepEndEntryPayload,
  type ModelStepStartEntryPayload,
} from "../src/git-checkpoint-history.js";

const ZERO_USAGE = {
  input: 0,
  output: 0,
  cacheRead: 0,
  cacheWrite: 0,
  totalTokens: 0,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

const treeId = (label: string) => createHash("sha1").update(label).digest("hex");

const assistant = (text: string): AssistantMessage => ({
  role: "assistant",
  content: [{ type: "text", text }],
  api: "openai-completions",
  provider: "openai",
  model: "test-model",
  usage: ZERO_USAGE,
  stopReason: "stop",
  timestamp: Date.now(),
});

const toolResult = (toolCallId: string): ToolResultMessage => ({
  role: "toolResult",
  toolCallId,
  toolName: "test-tool",
  content: [{ type: "text", text: toolCallId }],
  isError: false,
  timestamp: Date.now(),
});

function createSession() {
  const sessionManager = SessionManager.inMemory("/checkpoint-workspace");
  const identity: GitCheckpointHistoryIdentity = {
    sessionId: sessionManager.getSessionId(),
    checkpointScope: "scope-1",
    mode: "standalone",
  };
  return { sessionManager, identity };
}

const startPayload = (
  identity: GitCheckpointHistoryIdentity,
  stepId: string,
  tree: string,
): ModelStepStartEntryPayload => ({
  version: 1,
  session_id: identity.sessionId,
  checkpoint_scope: identity.checkpointScope,
  mode: identity.mode,
  step_id: stepId,
  tree_id: treeId(tree),
  source_state: { kind: "standalone" },
});

const undoPayload = (
  identity: GitCheckpointHistoryIdentity,
  label: string,
): GitCheckpointUndoEntryPayload => ({
  version: 1,
  session_id: identity.sessionId,
  checkpoint_scope: identity.checkpointScope,
  mode: identity.mode,
  record: {
    paths: [`src/${label}.ts`],
    restored_tree_id: treeId(`${label}-restored`),
    safety_tree_id: treeId(`${label}-safety`),
  },
});

function appendStep(
  sessionManager: SessionManager,
  identity: GitCheckpointHistoryIdentity,
  options: {
    stepId: string;
    changedPaths: string[];
    skippedPaths?: string[];
    ignoredPaths?: string[];
    toolCallIds?: string[];
  },
) {
  const startEntryId = sessionManager.appendCustomEntry(
    GIT_CHECKPOINT_MODEL_STEP_START_ENTRY_TYPE,
    startPayload(identity, options.stepId, `${options.stepId}-start`),
  );
  const assistantId = sessionManager.appendMessage(assistant(options.stepId));
  const toolResultIds = (options.toolCallIds ?? []).map((id) =>
    sessionManager.appendMessage(toolResult(id)),
  );
  const resultLeafId = sessionManager.getLeafId();
  if (resultLeafId === null) throw new Error("Expected a result leaf");
  const endPayload: ModelStepEndEntryPayload = {
    version: 1,
    session_id: identity.sessionId,
    checkpoint_scope: identity.checkpointScope,
    mode: identity.mode,
    step_id: options.stepId,
    start_entry_id: startEntryId,
    result_leaf_id: resultLeafId,
    tree_id: treeId(`${options.stepId}-end`),
    source_state: { kind: "standalone" },
    changed_paths: options.changedPaths,
    skipped_paths: options.skippedPaths ?? [],
    tool_call_ids: options.toolCallIds ?? [],
  };
  if (options.ignoredPaths) endPayload.ignored_paths = options.ignoredPaths;
  const endEntryId = sessionManager.appendCustomEntry(
    GIT_CHECKPOINT_MODEL_STEP_END_ENTRY_TYPE,
    endPayload,
  );
  return { assistantId, toolResultIds, endEntryId };
}

describe("Worktree Checkpoint history", () => {
  test("filters invalid or foreign records and isolates branch undo records and tombstones", () => {
    const { sessionManager, identity } = createSession();
    const rootId = sessionManager.appendMessage({ role: "user", content: "root", timestamp: 0 });
    const valid = appendStep(sessionManager, identity, {
      stepId: "valid",
      changedPaths: ["src/valid.ts"],
    });
    sessionManager.appendCustomEntry(GIT_CHECKPOINT_MODEL_STEP_START_ENTRY_TYPE, { nope: true });
    for (const [stepId, override] of [
      ["unsupported", { version: 2 }],
      ["foreign", { session_id: "other" }],
      ["scope", { checkpoint_scope: "other" }],
      ["mode", { mode: "repository", source_state: { kind: "unborn" } }],
    ] as const) {
      sessionManager.appendCustomEntry(GIT_CHECKPOINT_MODEL_STEP_START_ENTRY_TYPE, {
        ...startPayload(identity, stepId, "t"),
        ...override,
      });
    }
    const badStart = sessionManager.appendCustomEntry(
      GIT_CHECKPOINT_MODEL_STEP_START_ENTRY_TYPE,
      startPayload(identity, "bad-path", "t"),
    );
    const badLeaf = sessionManager.appendMessage(assistant("bad"));
    sessionManager.appendCustomEntry(GIT_CHECKPOINT_MODEL_STEP_END_ENTRY_TYPE, {
      ...startPayload(identity, "bad-path", "t"),
      start_entry_id: badStart,
      result_leaf_id: badLeaf,
      changed_paths: ["../escape"],
      skipped_paths: [],
      tool_call_ids: [],
    });

    expect(replayGitCheckpointHistory(sessionManager.getEntries(), identity).checkpoints).toEqual([
      expect.objectContaining({ stepId: "valid", endEntryId: valid.endEntryId }),
    ]);

    const undoId = sessionManager.appendCustomEntry(
      GIT_CHECKPOINT_UNDO_ENTRY_TYPE,
      undoPayload(identity, "branch-a"),
    );
    sessionManager.branch(rootId);
    sessionManager.appendMessage({ role: "user", content: "b", timestamp: 1 });
    expect(replayGitCheckpointUndo(sessionManager.getBranch(), identity)).toBeUndefined();

    sessionManager.branch(undoId);
    expect(replayGitCheckpointUndo(sessionManager.getBranch(), identity)).toMatchObject({
      paths: ["src/branch-a.ts"],
    });
    expect(
      replayGitCheckpointUndo(sessionManager.getBranch(), { ...identity, sessionId: "forked" }),
    ).toBeUndefined();
    sessionManager.appendCustomEntry(GIT_CHECKPOINT_UNDO_ENTRY_TYPE, {
      ...undoPayload(identity, "tombstone"),
      record: null,
    } satisfies GitCheckpointUndoEntryPayload);
    expect(replayGitCheckpointUndo(sessionManager.getBranch(), identity)).toBeNull();
  });

  test("maps user, exact assistant, and mid-batch tool-result selections to Target Checkpoints", () => {
    const { sessionManager, identity } = createSession();
    const rootUserId = sessionManager.appendMessage({ role: "user", content: "r", timestamp: 0 });
    const first = appendStep(sessionManager, identity, {
      stepId: "first",
      changedPaths: ["first.ts"],
    });
    const userId = sessionManager.appendMessage({ role: "user", content: "u", timestamp: 1 });
    const second = appendStep(sessionManager, identity, {
      stepId: "second",
      changedPaths: ["second.ts"],
      toolCallIds: ["a", "b"],
    });
    const history = replayGitCheckpointHistory(sessionManager.getEntries(), identity);

    const plan = (selectedTargetId: string) =>
      planGitCheckpointNavigation(history, { oldLeafId: second.endEntryId, selectedTargetId });
    expect(plan(rootUserId)).toMatchObject({ kind: "unavailable" });
    expect(plan(first.assistantId)).toMatchObject({ targetCheckpoint: { stepId: "first" } });
    expect(plan(userId)).toMatchObject({ targetCheckpoint: { stepId: "first" } });
    expect(plan(second.assistantId)).toMatchObject({ targetCheckpoint: { stepId: "first" } });
    for (const id of second.toolResultIds) {
      expect(plan(id)).toMatchObject({ targetCheckpoint: { stepId: "second" } });
    }
  });

  test("plans backward, forward, and sideways path unions with ignored-path inheritance", () => {
    const { sessionManager, identity } = createSession();
    sessionManager.appendMessage({ role: "user", content: "1", timestamp: 0 });
    const first = appendStep(sessionManager, identity, {
      stepId: "first",
      changedPaths: ["shared.ts", "first.ts"],
      ignoredPaths: [".env"],
    });
    sessionManager.appendMessage({ role: "user", content: "2", timestamp: 1 });
    const second = appendStep(sessionManager, identity, {
      stepId: "second",
      changedPaths: [".env", "shared.ts", "second.ts"],
      ignoredPaths: [],
    });
    sessionManager.appendMessage({ role: "user", content: "3", timestamp: 2 });
    const third = appendStep(sessionManager, identity, {
      stepId: "third",
      changedPaths: ["third.ts"],
    });
    sessionManager.branch(first.endEntryId);
    sessionManager.appendMessage({ role: "user", content: "s", timestamp: 3 });
    const sibling = appendStep(sessionManager, identity, {
      stepId: "sibling",
      changedPaths: ["shared.ts", "sibling.ts"],
      skippedPaths: ["ignored.log", "sibling.ts"],
    });
    const history = replayGitCheckpointHistory(sessionManager.getEntries(), identity);

    expect(gitCheckpointIgnoredPathsAt(history, first.endEntryId)).toEqual([".env"]);
    expect(gitCheckpointIgnoredPathsAt(history, third.endEntryId)).toEqual([]);
    expect(
      planGitCheckpointNavigation(history, {
        oldLeafId: third.endEntryId,
        selectedTargetId: first.assistantId,
      }),
    ).toMatchObject({
      kind: "ready",
      changedPaths: ["second.ts", "shared.ts", "third.ts"],
      skippedPaths: [".env"],
    });
    expect(
      planGitCheckpointNavigation(history, {
        oldLeafId: first.endEntryId,
        selectedTargetId: second.assistantId,
      }),
    ).toMatchObject({
      kind: "ready",
      changedPaths: [".env", "second.ts", "shared.ts"],
      skippedPaths: [],
    });
    expect(
      planGitCheckpointNavigation(history, {
        oldLeafId: second.endEntryId,
        selectedTargetId: sibling.assistantId,
      }),
    ).toMatchObject({
      kind: "ready",
      changedPaths: ["second.ts", "shared.ts"],
      skippedPaths: [".env", "ignored.log", "sibling.ts"],
    });
  });
});
