import { fauxAssistantMessage, type Message } from "@earendil-works/pi-ai";
import { describe, expect, it } from "vite-plus/test";
import {
  capText,
  combineEvidence,
  evidenceItemsCost,
  fitEvidence,
  messageOrigins,
  projectEvidence,
  projectEvidenceItem,
  shortenEvidence,
  type EvidenceItem,
} from "../src/evidence.js";

const image = { type: "image", mimeType: "image/png", data: "iVBORw0KGgo=" } as const;
const assistant = (content: Extract<Message, { role: "assistant" }>["content"]) => ({
  ...fauxAssistantMessage(""),
  content,
  stopReason: "toolUse" as const,
});
const marker = (omitted: number) => `[cut ${omitted}]`;

describe("evidence", () => {
  it("disambiguates shared-timestamp message origins by exact match, then order, then unknown", () => {
    const sources: Parameters<typeof messageOrigins>[1] = [
      { role: "custom", customType: "note", content: "finding", display: true, timestamp: 7 },
      { role: "user", content: "hello", timestamp: 7 },
    ];
    const user = (content: string): Message => ({ role: "user", content, timestamp: 7 });
    expect(messageOrigins([user("changed"), user("hello")], sources)).toEqual(["custom", "user"]);
    expect(messageOrigins([user("a"), user("b"), user("c")], sources)).toEqual([
      "custom",
      "user",
      "unknown",
    ]);
  });

  it("caps only tool-result text without growing it or splitting surrogate pairs", () => {
    const cap = { limit: 100, marker };
    const text = `${"H".repeat(300)}${"M".repeat(400)}${"T".repeat(300)}`;
    const capped = projectEvidence(
      [
        { role: "user", content: text, timestamp: 1 },
        {
          role: "toolResult",
          toolCallId: "c1",
          toolName: "read",
          content: [{ type: "text", text }],
          isError: false,
          timestamp: 2,
        },
      ],
      { toolResultCap: cap },
    );
    expect(capped.messages[0]).toEqual({ role: "user", content: text });
    expect(capped.messages[1]).toMatchObject({
      content: [{ type: "text", text: `${"H".repeat(50)}\n[cut 900]\n${"T".repeat(50)}` }],
    });
    expect(capText("x".repeat(101), cap)).toBe("x".repeat(101));
    const emoji = capText("😀".repeat(200), cap);
    expect(emoji).not.toMatch(
      /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/,
    );
  });

  it("shortens oversized tool-call args, fits items to an allowance, and renumbers combined images", () => {
    const messages: Message[] = [
      assistant([
        { type: "toolCall", id: "c", name: "write", arguments: { text: "A".repeat(400) } },
      ]),
      {
        role: "toolResult",
        toolCallId: "c",
        toolName: "write",
        content: [{ type: "text", text: "T".repeat(500) }, image],
        isError: false,
        timestamp: 2,
      },
    ];
    const source: EvidenceItem[] = messages.flatMap((message) => {
      const item = projectEvidenceItem(message);
      return item ? [item] : [];
    });

    const [shortCall] = shortenEvidence(source, 20, marker);
    expect(shortCall?.message).toMatchObject({
      content: [{ arguments: { shortenedJson: expect.stringContaining("[cut ") } }],
    });

    const allowance = evidenceItemsCost(source) - 60;
    const fitted = fitEvidence(source, allowance, marker);
    expect(fitted).toBeDefined();
    expect(evidenceItemsCost(fitted ?? [])).toBeLessThanOrEqual(allowance);
    expect(fitEvidence(source, 1, marker)).toBeUndefined();

    const [, toolResult] = source;
    const combined = combineEvidence(toolResult ? [toolResult, toolResult] : []);
    expect(
      combined.messages.map((m) => (m.role === "toolResult" ? m.content[1] : undefined)),
    ).toEqual([
      { type: "image", attachment: 1 },
      { type: "image", attachment: 2 },
    ]);
  });
});
