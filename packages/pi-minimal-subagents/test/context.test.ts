import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type {
  AssistantMessage,
  ToolResultMessage,
  Usage,
  UserMessage,
} from "@earendil-works/pi-ai";
import { describe, expect, it } from "vite-plus/test";
import {
  assembleImportedContext,
  selectChildAgentTranscript,
} from "../src/minimal-subagents-context.js";

const ZERO_USAGE: Usage = {
  input: 0,
  output: 0,
  cacheRead: 0,
  cacheWrite: 0,
  totalTokens: 0,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

function userMessage(content: UserMessage["content"], timestamp = 1): UserMessage {
  return { role: "user", content, timestamp };
}

function assistantMessage(text: string): AssistantMessage {
  return {
    role: "assistant",
    content: [{ type: "text", text }],
    api: "openai-completions",
    provider: "openai",
    model: "model",
    usage: ZERO_USAGE,
    stopReason: "stop",
    timestamp: 2,
  };
}

describe("minimal subagents context", () => {
  it("quotes every parent role so the child never replays the parent's turns as its own", () => {
    const image = { type: "image" as const, data: "x", mimeType: "image/png" };
    const assistant: AssistantMessage = {
      ...assistantMessage("I will spawn a child"),
      content: [
        { type: "thinking", thinking: "private reasoning" },
        { type: "text", text: "I will spawn a child" },
        { type: "toolCall", id: "call-1", name: "subagent", arguments: { task: "x" } },
      ],
    };
    const toolResult: ToolResultMessage = {
      role: "toolResult",
      toolCallId: "call-1",
      toolName: "subagent",
      content: [{ type: "text", text: "spawned" }, image],
      isError: true,
      timestamp: 3,
    };
    const messages: AgentMessage[] = [
      { role: "compactionSummary", summary: "earlier work", tokensBefore: 10, timestamp: 0 },
      userMessage("spawn one"),
      assistant,
      { ...assistantMessage(""), content: [{ type: "thinking", thinking: "only reasoning" }] },
      toolResult,
      { role: "custom", customType: "steer", content: "note", display: false, timestamp: 4 },
      { role: "system", content: "", sections: { tools: "parent tools" }, timestamp: 4 },
      {
        role: "bashExecution",
        command: "secret",
        output: "hidden",
        exitCode: 0,
        cancelled: false,
        truncated: false,
        excludeFromContext: true,
        timestamp: 6,
      },
    ];
    const { messages: imported } = assembleImportedContext("inherit", messages, "mid");
    expect(imported.every((message) => message.role === "custom")).toBe(true);
    const rendered = imported.map((message) =>
      message.role === "custom" && Array.isArray(message.content)
        ? message.content.map((part) => (part.type === "text" ? part.text : "[image]")).join("|")
        : "",
    );
    expect(rendered).toEqual([
      '<parent_message from="mid" role="compaction summary">|earlier work|</parent_message>',
      '<parent_message from="mid" role="user">|spawn one|</parent_message>',
      '<parent_message from="mid" role="assistant">|I will spawn a child|[tool call subagent] {"task":"x"}|</parent_message>',
      '<parent_message from="mid" role="tool result subagent (error)">|spawned|[image]|</parent_message>',
      '<parent_message from="mid" role="context message: steer">|note|</parent_message>',
    ]);
    expect(assembleImportedContext("omit", messages, "mid")).toEqual({
      messages: [],
      compact: false,
    });
  });

  it("retains tool pairs across cutoff, redacts raw image bytes, omits hidden entries, and never duplicates committed streaming", () => {
    const image = { type: "image" as const, data: "private image bytes", mimeType: "image/png" };
    const firstCall = {
      ...assistantMessage("old work"),
      content: [
        { type: "text" as const, text: "old work" },
        { type: "toolCall" as const, id: "call-across-cutoff", name: "read", arguments: {} },
      ],
    };
    const filler = Array.from({ length: 24 }, (_, index) => userMessage(`filler ${index}`));
    const pairedResult: ToolResultMessage = {
      role: "toolResult",
      toolCallId: "call-across-cutoff",
      toolName: "read",
      content: [{ type: "text", text: "paired" }, image],
      isError: false,
      timestamp: 30,
    };
    const committed = assistantMessage("already committed");

    const snapshot = selectChildAgentTranscript(
      [
        firstCall,
        ...filler,
        {
          role: "custom",
          customType: "hidden",
          content: "bookkeeping",
          display: false,
          timestamp: 29,
        },
        pairedResult,
        committed,
      ],
      committed,
    );

    expect(snapshot.messages[0]).toEqual(firstCall);
    expect(snapshot.messages).toContainEqual({
      ...pairedResult,
      content: [
        { type: "text", text: "paired" },
        { type: "text", text: "[Image: image/png]" },
      ],
    });
    expect(snapshot.streamingAssistantIndex).toBeUndefined();
    expect(JSON.stringify(snapshot.messages)).not.toMatch(/private image bytes|bookkeeping/);
  });
});
