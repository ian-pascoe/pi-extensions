import { expect, it } from "vite-plus/test";
import { fauxAssistantMessage, type Context, type Message } from "@earendil-works/pi-ai";
import {
  messageOrigins,
  projectEvidence,
  projectObservedSetup,
  selectContextSeed,
  toolCallRef,
} from "../src/advisor-evidence.js";

const longCallId = `call_${"x".repeat(420)}|fc_${"y".repeat(40)}`;
const image = { type: "image", mimeType: "image/png", data: "iVBORw0KGgo=" } as const;
const usage = fauxAssistantMessage("").usage;
const assistant = (content: Extract<Message, { role: "assistant" }>["content"]) => ({
  ...fauxAssistantMessage(""),
  content,
  api: "anthropic-messages",
  provider: "anthropic",
  model: "fixture-model",
  responseId: "msg_01FixtureResponseIdentifier",
  usage,
  stopReason: "toolUse" as const,
  timestamp: 1700000000000,
});

/** A representative observed transcript as Pi stores it, signatures and display details included. */
const transcript: Context = {
  systemPrompt: "You are a coding agent. Follow the user's instructions.",
  tools: [
    {
      name: "read",
      description: `Read the contents of a file. Supports text files and images.\n${"Long usage guidance. ".repeat(40)}`,
      parameters: {
        type: "object",
        properties: { path: { type: "string", description: "Path to read".repeat(10) } },
        required: ["path"],
      },
    },
    {
      name: "bash",
      description: "Execute a bash command in the current working directory",
      parameters: {
        type: "object",
        properties: { command: { type: "string", description: "Command".repeat(20) } },
        required: ["command"],
      },
    },
  ],
  messages: [
    { role: "user", content: "Fix the failing parser test.", timestamp: 1700000000000 },
    assistant([
      {
        type: "thinking",
        thinking: "I should read the parser first.",
        thinkingSignature: "S".repeat(1200),
      },
      {
        type: "thinking",
        thinking: "[Reasoning redacted]",
        thinkingSignature: "E".repeat(800),
        redacted: true,
      },
      { type: "text", text: "Reading the parser.", textSignature: "T".repeat(120) },
      {
        type: "toolCall",
        id: longCallId,
        name: "read",
        arguments: { path: "src/parser.ts" },
        thoughtSignature: "G".repeat(600),
      },
    ]),
    {
      role: "toolResult",
      toolCallId: longCallId,
      toolName: "read",
      content: [{ type: "text", text: "ENOENT: src/parser.ts" }, image],
      details: { screen: "#".repeat(3000), truncation: { content: "~".repeat(1000) } },
      nestedCalls: { calls: [{ id: "nested", name: "ls", status: "ok" }], complete: true },
      isError: true,
      timestamp: 1700000000001,
    },
    {
      role: "user",
      content: [{ type: "text", text: "Here is the screenshot." }, image],
      timestamp: 1700000000002,
    },
    {
      ...assistant([{ type: "text", text: "Partial" }]),
      stopReason: "error",
      errorMessage: "Provider overloaded",
      diagnostics: [
        {
          type: "provider_retry",
          timestamp: 1700000000003,
          details: { transformations: ["~".repeat(500)] },
        },
      ],
    },
    { ...assistant([{ type: "text", text: "Truncated answ" }]), stopReason: "length" },
  ],
};

it("projects Review evidence to what the observed model received", () => {
  const { messages, images } = projectEvidence(transcript.messages);
  const ref = toolCallRef(longCallId);
  expect(ref).toMatch(/^[\w-]{8}$/);
  expect(messages).toEqual([
    { role: "user", content: "Fix the failing parser test." },
    {
      role: "assistant",
      content: [
        { type: "thinking", thinking: "I should read the parser first." },
        { type: "thinking", redacted: true },
        { type: "text", text: "Reading the parser." },
        { type: "toolCall", ref, name: "read", arguments: { path: "src/parser.ts" } },
      ],
    },
    {
      role: "toolResult",
      ref,
      toolName: "read",
      isError: true,
      content: [
        { type: "text", text: "ENOENT: src/parser.ts" },
        { type: "image", attachment: 1 },
      ],
    },
    {
      role: "user",
      content: [
        { type: "text", text: "Here is the screenshot." },
        { type: "image", attachment: 2 },
      ],
    },
    {
      role: "assistant",
      content: [{ type: "text", text: "Partial" }],
      stopReason: "error",
      errorMessage: "Provider overloaded",
    },
    {
      role: "assistant",
      content: [{ type: "text", text: "Truncated answ" }],
      stopReason: "length",
    },
  ]);
  expect(images).toEqual([image, image]);
});

it("presents the Observed Setup as tool names with one-line summaries", () => {
  expect(projectObservedSetup(transcript)).toEqual({
    systemPrompt: transcript.systemPrompt,
    tools: [
      { name: "read", summary: "Read the contents of a file." },
      { name: "bash", summary: "Execute a bash command in the current working directory" },
    ],
  });
});

const code = (index: number) =>
  `export function parse${index}(input: string): Node {\n  if (input === "\\n") return { "kind": "newline", "path": "C:\\\\src\\\\${index}" };\n\treturn parseExpression(input, { "strict": true });\n}\n`;

/** A long observed conversation: one request, then tool batches with the given results. */
function conversation(batches: number, result: (index: number) => string): Message[] {
  const messages: Message[] = [
    { role: "user", content: "Original request: refactor the parser.", timestamp: 1 },
  ];
  for (let index = 0; index < batches; index++) {
    messages.push(
      assistant([
        { type: "toolCall", id: `call-${index}`, name: "read", arguments: { path: `f${index}` } },
      ]),
      {
        role: "toolResult",
        toolCallId: `call-${index}`,
        toolName: "read",
        content: [{ type: "text", text: result(index) }],
        isError: false,
        timestamp: 2,
      },
    );
  }
  messages.push({ ...assistant([{ type: "text", text: "Refactor done." }]), stopReason: "stop" });
  return messages;
}

/** Pi's chars/4 estimate of the seed JSON a Review actually receives. */
const sentTokens = (seed: ReturnType<typeof selectContextSeed>) =>
  Math.ceil(
    JSON.stringify({ observedSetup: seed.observedSetup, messages: seed.messages }).length / 4,
  );

it("bounds the sent Context Seed by its token budget while keeping the original request and newest tail", () => {
  const messages = conversation(40, (index) => code(index).repeat(40));
  const budget = 6_000;
  const seed = selectContextSeed({ ...transcript, messages }, { budgetTokens: budget });
  const full = selectContextSeed({ ...transcript, messages }, { budgetTokens: 10_000_000 });
  expect(sentTokens(full)).toBeGreaterThan(budget * 2);
  expect(sentTokens(seed)).toBeLessThanOrEqual(budget);
  expect(sentTokens(seed)).toBeGreaterThan(budget * 0.75);
  expect(seed.messages[0]).toEqual({
    role: "user",
    content: "Original request: refactor the parser.",
  });
  expect(seed.messages.at(-1)).toEqual({
    role: "assistant",
    content: [{ type: "text", text: "Refactor done." }],
  });
  const tail = seed.kept.slice(1);
  expect(tail).toEqual(tail.map((_position, index) => messages.length - tail.length + index));
  expect(seed.kept[1]).toBeGreaterThan(1);
});

it("never separates a tool call from its result at any budget", () => {
  const messages = conversation(4, (index) => `result ${index} ${"y".repeat(3000 * index)}`);
  messages.splice(
    -1,
    0,
    assistant([
      { type: "toolCall", id: "a", name: "read", arguments: { path: "a" } },
      { type: "toolCall", id: "b", name: "read", arguments: { path: "b" } },
    ]),
    ...["a", "b"].map((id): Message => ({
      role: "toolResult",
      toolCallId: id,
      toolName: "read",
      content: [{ type: "text", text: "z".repeat(5000) }],
      isError: false,
      timestamp: 3,
    })),
  );
  for (const budget of [100, 1_100, 3_600, 7_850]) {
    const seed = selectContextSeed({ ...transcript, messages }, { budgetTokens: budget });
    const calls = seed.messages.flatMap((message) =>
      message.role === "assistant"
        ? message.content.flatMap((block) => (block.type === "toolCall" ? [block.ref] : []))
        : [],
    );
    const results = seed.messages.flatMap((message) =>
      message.role === "toolResult" ? [message.ref] : [],
    );
    expect(results).toEqual(calls);
  }
});

it("always keeps the newest turn and its request, shortening oversized text with a marker", () => {
  const messages: Message[] = [
    ...conversation(3, (index) => `result ${index}`),
    { role: "user", content: "Now read the big log.", timestamp: 3 },
    assistant([{ type: "toolCall", id: "log", name: "read", arguments: { path: "big.log" } }]),
    {
      role: "toolResult",
      toolCallId: "log",
      toolName: "read",
      content: [{ type: "text", text: "L".repeat(200_000) }],
      isError: false,
      timestamp: 4,
    },
  ];
  const seed = selectContextSeed({ ...transcript, messages }, { budgetTokens: 3_000 });
  const [request, prompt, call, result] = seed.messages;
  expect(request).toEqual({ role: "user", content: "Original request: refactor the parser." });
  expect(prompt).toEqual({ role: "user", content: "Now read the big log." });
  expect(call).toMatchObject({ role: "assistant", content: [{ name: "read" }] });
  expect(result).toMatchObject({ role: "toolResult", ref: toolCallRef("log") });
  expect(JSON.stringify(result)).toMatch(/characters omitted from the Context Seed/);
  expect(seed.shortened).toBeGreaterThan(0);
  expect(sentTokens(seed)).toBeLessThanOrEqual(3_000);
});

it("takes the original request from real user requests, not converted summaries or findings", () => {
  const user = (content: string, timestamp: number): Message => ({
    role: "user",
    content,
    timestamp,
  });
  const summary = user("The conversation history before this point was compacted: parser goal.", 1);
  const nitText = "Advisor nit: rename the helper.";
  const nit = user(nitText, 2);
  const command = user("Ran `ls`\n```\nsrc\n```", 3);
  const request = user("Now also add tests.", 4);
  const rest = conversation(8, (index) => `result ${index} ${"x".repeat(2000)}`).slice(1);
  const messages = [summary, nit, command, request, ...rest];
  const origins = messageOrigins(messages, [
    { role: "compactionSummary", summary: "parser goal.", tokensBefore: 1, timestamp: 1 },
    { role: "custom", customType: "pi-advisor", content: nitText, display: true, timestamp: 2 },
    {
      role: "bashExecution",
      command: "ls",
      output: "src",
      exitCode: 0,
      cancelled: false,
      truncated: false,
      timestamp: 3,
    },
    request,
    ...rest,
  ]);
  expect(origins.slice(0, 4)).toEqual(["compactionSummary", "custom", "bashExecution", "user"]);
  const seed = selectContextSeed({ ...transcript, messages }, { budgetTokens: 1_500, origins });
  expect(seed.messages.slice(0, 2)).toEqual([
    { role: "user", content: summary.content },
    { role: "user", content: request.content },
  ]);
  const uncompacted = selectContextSeed(
    { ...transcript, messages: messages.slice(1) },
    { budgetTokens: 1_500, origins: origins.slice(1) },
  );
  expect(uncompacted.messages[0]).toEqual({ role: "user", content: request.content });
});
