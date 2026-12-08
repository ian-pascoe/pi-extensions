import { readFile, rm } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import { dirname } from "node:path";
import { expectToolOutputMatches } from "@ian-pascoe/pi-utils/tool-testing";
import { Type } from "typebox";
import { Value } from "typebox/value";
import { afterEach, describe, expect, test, vi } from "vite-plus/test";
import {
  createWebSearchTool,
  redactWebSearchApiKey,
  selectSearchProvider,
  type SearchProvider,
  type WebSearchToolOptions,
} from "../src/web-search.js";
import { toToolContext } from "./tool-context.js";
import { createWebToolsTestRunner } from "./web-tools-test-harness.js";

type RecordedRequest = {
  readonly body: unknown;
  readonly headers: Readonly<Record<string, string | string[] | undefined>>;
  readonly url: string;
};

type TestResponse = {
  readonly body: string;
  readonly headers?: Readonly<Record<string, string>>;
  readonly status?: number;
};

const servers: Server[] = [];
const spillDirectories: string[] = [];

afterEach(async () => {
  for (const server of servers.splice(0)) {
    server.closeAllConnections();
    await new Promise<void>((resolveClose) => server.close(() => resolveClose()));
  }
  await Promise.all(
    spillDirectories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })),
  );
});

async function startServer(
  respond: (request: RecordedRequest) => TestResponse | undefined,
): Promise<{ readonly baseUrl: string; readonly requests: RecordedRequest[] }> {
  const requests: RecordedRequest[] = [];
  const server = createServer(async (request, response) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    }
    const recorded = {
      url: request.url ?? "",
      headers: request.headers,
      body: JSON.parse(Buffer.concat(chunks).toString("utf8")),
    } satisfies RecordedRequest;
    requests.push(recorded);
    const result = respond(recorded);
    if (result === undefined) return;
    response.writeHead(result.status ?? 200, result.headers);
    response.end(result.body);
  });
  await new Promise<void>((resolveListen) => server.listen(0, "127.0.0.1", resolveListen));
  servers.push(server);
  const address = server.address();
  // oxlint-disable-next-line anti-slop/no-runtime-typeof -- Node exposes a documented string-or-address transport union here.
  if (address === null || typeof address === "string") throw new Error("Expected TCP test server");
  return { baseUrl: `http://127.0.0.1:${address.port}`, requests };
}

function mcpResult(text: string): string {
  return JSON.stringify({
    jsonrpc: "2.0",
    id: 1,
    result: { content: [{ type: "text", text }] },
  });
}

async function executeSearch(
  provider: SearchProvider,
  options: WebSearchToolOptions,
  parameters: {
    readonly query: string;
    readonly numResults?: number;
    readonly contextMaxCharacters?: number;
  },
  signal?: AbortSignal,
) {
  const toolDefinition = createWebSearchTool(options);
  const runner = await createWebToolsTestRunner(
    (pi) => pi.registerTool(toolDefinition),
    provider === "exa" ? "session-b" : "session-a",
  );
  return toolDefinition.execute(
    "search-call",
    parameters,
    signal,
    undefined,
    toToolContext(runner.createContext()),
  );
}

async function searchWithText(
  provider: SearchProvider,
  providerText: string,
  parameters: Parameters<typeof executeSearch>[2],
) {
  const server = await startServer(() => ({ body: mcpResult(providerText) }));
  const result = await executeSearch(
    provider,
    { exaUrl: `${server.baseUrl}/exa`, parallelUrl: `${server.baseUrl}/parallel` },
    parameters,
  );
  const part = result.content[0];
  if (part?.type !== "text") throw new Error("Expected text search result");
  return { result, text: part.text };
}

describe("Web Search", () => {
  test("selects provider deterministically via FNV-1a parity and redacts wrapped API keys in JSON", () => {
    expect(selectSearchProvider("")).toBe("exa");
    expect(selectSearchProvider("session-a")).toBe("parallel");
    expect(selectSearchProvider("session-b")).toBe("exa");
    expect(JSON.stringify(redactWebSearchApiKey("hidden"))).toBe('"[REDACTED]"');
  });

  test("dispatches Exa with query auth, defaults, and 4096-code-point objective cap", async () => {
    const server = await startServer(() => ({ body: mcpResult("exa results") }));
    const secret = "exa secret";
    const result = await executeSearch(
      "exa",
      {
        exaUrl: `${server.baseUrl}/exa`,
        parallelUrl: `${server.baseUrl}/parallel`,
        exaApiKey: redactWebSearchApiKey(secret),
      },
      { query: "current Pi release", numResults: 3 },
    );

    expect(server.requests[0]).toMatchObject({
      url: "/exa?exaApiKey=exa+secret",
      body: {
        method: "tools/call",
        params: {
          name: "web_search_exa",
          arguments: {
            query: "current Pi release",
            objective: "current Pi release",
            numResults: 3,
          },
        },
      },
    });
    expect(result.structuredContent).toEqual({ provider: "exa", content: "exa results" });
    expect(JSON.stringify(result)).not.toContain(secret);

    const longQuery = `${"😀".repeat(4_095)}ab${"c".repeat(100)}`;
    await executeSearch(
      "exa",
      { exaUrl: `${server.baseUrl}/exa`, parallelUrl: `${server.baseUrl}/parallel` },
      { query: longQuery },
    );
    expect(server.requests[1]?.body).toMatchObject({
      params: {
        arguments: { query: longQuery, objective: `${"😀".repeat(4_095)}a`, numResults: 8 },
      },
    });
  });

  test("dispatches Parallel with bearer auth, SSE parsing, and without Exa-only wire fields", async () => {
    const server = await startServer(() => ({
      body: `data: [DONE]\n\nevent: message\ndata: ${mcpResult("parallel results")}\n\n`,
      headers: { "content-type": "text/event-stream" },
    }));
    const secret = "parallel-secret";
    const result = await executeSearch(
      "parallel",
      {
        exaUrl: `${server.baseUrl}/exa`,
        parallelUrl: `${server.baseUrl}/parallel`,
        parallelApiKey: redactWebSearchApiKey(secret),
      },
      { query: "Effect TypeScript", numResults: 20, contextMaxCharacters: 50_000 },
    );

    expect(server.requests[0]).toMatchObject({
      url: "/parallel",
      headers: { authorization: `Bearer ${secret}`, "user-agent": "pi-web-tools" },
      body: {
        params: {
          name: "web_search",
          arguments: {
            objective: "Effect TypeScript",
            search_queries: ["Effect TypeScript"],
            session_id: expect.any(String),
          },
        },
      },
    });
    expect(JSON.stringify(server.requests[0]?.body)).not.toContain("numResults");
    expect(result.structuredContent).toEqual({ provider: "parallel", content: "parallel results" });
    expect(JSON.stringify(result)).not.toContain(secret);
  });

  test("rejects whitespace-only queries before transport and keeps no-results notice uncut", async () => {
    const fetch = vi.fn<typeof globalThis.fetch>();
    await expect(executeSearch("exa", { fetch }, { query: "  \n\t " })).rejects.toThrow();
    expect(fetch).not.toHaveBeenCalled();

    const server = await startServer(() => ({
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        result: { content: [{ type: "image", data: "ignored" }] },
      }),
    }));
    const empty = await executeSearch(
      "exa",
      { exaUrl: `${server.baseUrl}/exa`, parallelUrl: `${server.baseUrl}/parallel` },
      { query: "nothing", contextMaxCharacters: 5 },
    );
    expect(empty.structuredContent).toEqual({
      provider: "exa",
      content: "No search results found. Please try a different query.",
    });
  });

  test("joins multi-line SSE events and skips notifications and mismatched request IDs", async () => {
    const notification = JSON.stringify({ jsonrpc: "2.0", method: "notifications/message" });
    const otherId = JSON.stringify({ jsonrpc: "2.0", id: 2, result: { isError: true } });
    const [head, tail] = [
      '{"jsonrpc":"2.0","id":1,',
      '"result":{"content":[{"type":"text","text":"the answer"}]}}',
    ];
    const server = await startServer(() => ({
      body: `data:${notification}\n\ndata: ${otherId}\n\ndata: ${head}\ndata: ${tail}\n\n`,
      headers: { "content-type": "text/event-stream" },
    }));
    const result = await executeSearch(
      "exa",
      { exaUrl: `${server.baseUrl}/exa` },
      { query: "streamed" },
    );
    expect(result.content).toEqual([{ type: "text", text: "the answer" }]);
  });

  test("handles MCP isError, JSON-RPC errors, Exa-only rate-limit meta, HTTP errors with JSON detail, and malformed bodies", async () => {
    const failWith = async (provider: SearchProvider, respond: TestResponse) => {
      const server = await startServer(() => respond);
      return executeSearch(
        provider,
        { exaUrl: `${server.baseUrl}/exa`, parallelUrl: `${server.baseUrl}/parallel` },
        { query: "q" },
      ).catch((cause: unknown) => (cause instanceof Error ? cause.message : String(cause)));
    };

    expect(
      await failWith("exa", {
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          result: { isError: true, content: [{ type: "text", text: "bad query" }] },
        }),
      }),
    ).toContain("Exa reported an error: bad query");

    expect(
      await failWith("parallel", {
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: null,
          error: { code: -32700, message: "Parse" },
        }),
      }),
    ).toContain("Parallel returned error -32700: Parse");

    const rateLimitedBody = JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      result: {
        _meta: { "ai.exa/rateLimited": true },
        content: [{ type: "text", text: "hit limit" }],
      },
    });
    expect(await failWith("exa", { body: rateLimitedBody })).toContain("Exa rate limit reached");
    // Parallel ignores Exa's rate-limit metadata key.
    const parallelServer = await startServer(() => ({ body: rateLimitedBody }));
    const parallelResult = await executeSearch(
      "parallel",
      { parallelUrl: `${parallelServer.baseUrl}/parallel` },
      { query: "q" },
    );
    expect(parallelResult.content).toEqual([{ type: "text", text: "hit limit" }]);

    expect(
      await failWith("parallel", {
        status: 400,
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", error: { code: -32700, message: "Bad" }, id: null }),
      }),
    ).toContain("HTTP 400 Bad Request: Parallel returned error -32700: Bad");

    expect(await failWith("exa", { body: "<html>bad gateway</html>" })).toContain(
      "unrecognized response",
    );
  });

  test("redacts echoed raw/encoded/split API keys before truncation and strips terminal/bidi sequences", async () => {
    const secret = "exa secret/key+1";
    const formEncoded = new URLSearchParams({ k: secret }).toString().slice(2);
    const splitByZeroWidth = `${secret.slice(0, 4)}\u200b${secret.slice(4)}`;
    const payload = `${"a".repeat(495)}${secret} ${encodeURIComponent(secret)} ${formEncoded} ${splitByZeroWidth}`;
    const server = await startServer(() => ({
      body: JSON.stringify({
        id: 1,
        result: { isError: true, content: [{ type: "text", text: payload }] },
      }),
    }));
    const message = await executeSearch(
      "exa",
      { exaUrl: `${server.baseUrl}/exa`, exaApiKey: redactWebSearchApiKey(secret) },
      { query: "q" },
    ).catch((cause: unknown) => (cause instanceof Error ? cause.message : String(cause)));
    expect(message).toContain(`${"a".repeat(495)}[REDA…`);
    expect(message).not.toContain(secret.slice(0, 4));
    expect(message).not.toContain("exa+secret");

    const controlServer = await startServer(() => ({
      body: JSON.stringify({
        id: 1,
        result: {
          isError: true,
          content: [{ type: "text", text: "bad\u001b[31m red\u001b]0;t\u0007\u202Eevil\u200B" }],
        },
      }),
    }));
    const sanitized = await executeSearch(
      "parallel",
      { parallelUrl: `${controlServer.baseUrl}/parallel` },
      { query: "q" },
    ).catch((cause: unknown) => (cause instanceof Error ? cause.message : String(cause)));
    expect(sanitized).toContain("bad red");
    expect(sanitized).not.toContain("\u001b");
    expect(sanitized).not.toContain("\u202E");
  });

  test("enforces caller abort, timeout deadline, and 256 KiB response limit", async () => {
    const stalled = await startServer(() => undefined);
    const controller = new AbortController();
    const pending = executeSearch(
      "exa",
      { exaUrl: `${stalled.baseUrl}/exa` },
      { query: "cancel" },
      controller.signal,
    );
    while (stalled.requests.length === 0)
      await new Promise((resolveDelay) => setTimeout(resolveDelay, 1));
    controller.abort();
    await expect(pending).rejects.toThrow(/request cancelled/);

    const deadline = new AbortController();
    const timeoutSpy = vi.spyOn(AbortSignal, "timeout").mockReturnValue(deadline.signal);
    try {
      let called = false;
      const slowFetch: typeof globalThis.fetch = (_input, init) => {
        called = true;
        return new Promise((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => reject(init.signal?.reason), {
            once: true,
          });
        });
      };
      const timedOut = executeSearch("exa", { fetch: slowFetch }, { query: "slow" });
      while (!called) await new Promise((resolveDelay) => setTimeout(resolveDelay, 1));
      deadline.abort(new DOMException("Timed out", "TimeoutError"));
      await expect(timedOut).rejects.toThrow(/timed out after 25 seconds/);
    } finally {
      timeoutSpy.mockRestore();
    }

    const oversized = await startServer(() => ({ body: "x".repeat(256 * 1024 + 1) }));
    await expect(
      executeSearch("parallel", { parallelUrl: `${oversized.baseUrl}/parallel` }, { query: "big" }),
    ).rejects.toThrow(/262144-byte limit/);
  });

  test("truncates oversized provider text, spills complete output, and conforms to outputSchema", async () => {
    const complete = Array.from({ length: 2_100 }, (_, index) => `result ${index}`).join("\n");
    const server = await startServer(() => ({ body: mcpResult(complete) }));
    const result = await executeSearch(
      "exa",
      { exaUrl: `${server.baseUrl}/exa` },
      { query: "many", contextMaxCharacters: 50_000 },
    );
    const path = result.details.truncation?.fullOutputPath;
    if (path === undefined) throw new Error("Expected search result spill");
    spillDirectories.push(dirname(path));

    expectToolOutputMatches(createWebSearchTool(), result);
    expect(await readFile(path, "utf8")).toBe(complete);
    expect(result.structuredContent).toEqual({
      provider: "exa",
      content: complete,
      full_output_path: path,
    });
  });

  test("trims Parallel JSON results to numResults before contextMaxCharacters, leaving non-JSON and Exa untouched", async () => {
    const parallelPayload = (count: number) =>
      JSON.stringify(
        {
          results: Array.from({ length: count }, (_, i) => ({
            url: `https://example.com/${i}`,
            title: `Result ${i}`,
          })),
        },
        null,
        2,
      );

    const { text: defaulted } = await searchWithText("parallel", parallelPayload(10), {
      query: "q",
    });
    const parsed = Value.Parse(
      Type.Object({ results: Type.Array(Type.Unknown()) }),
      JSON.parse(defaulted),
    );
    expect(parsed.results).toHaveLength(8);

    const { text: trimmedAndCut } = await searchWithText("parallel", parallelPayload(10), {
      query: "q",
      numResults: 1,
      contextMaxCharacters: 20,
    });
    expect(trimmedAndCut).toBe(
      `${parallelPayload(1).slice(0, 20)}\n\n[Search results cut at 20 characters]`,
    );

    expect(
      (await searchWithText("parallel", "plain prose", { query: "q", numResults: 1 })).text,
    ).toBe("plain prose");
    const raw = parallelPayload(10);
    expect((await searchWithText("exa", raw, { query: "q", numResults: 2 })).text).toBe(raw);
  });

  test("cuts text by Unicode code points at default and explicit contextMaxCharacters", async () => {
    const { text: cutEmoji } = await searchWithText("exa", "a😀é😀b", {
      query: "q",
      contextMaxCharacters: 2,
    });
    expect(cutEmoji).toBe("a😀\n\n[Search results cut at 2 characters]");
    expect(
      (await searchWithText("exa", "😀😀😀", { query: "q", contextMaxCharacters: 3 })).text,
    ).toBe("😀😀😀");

    const { text: defaultCut } = await searchWithText("parallel", "x".repeat(6_001), {
      query: "q",
    });
    expect(defaultCut).toContain("cut at 6000 characters");
    expect(defaultCut).toContain("contextMaxCharacters");
  });

  test("shares Exa budget fairly across results, drops N/A metadata, degrades to Title+URL, and falls back to plain cut", async () => {
    const exaBlock = (index: number, bodyLength: number, extraMeta = "") =>
      [
        `Title: Result ${index}`,
        `URL: https://example.com/${index}`,
        ...(extraMeta ? [extraMeta] : []),
        `Published Date: 2025-01-0${index}`,
        "Highlights:",
        String(index).repeat(bodyLength),
      ].join("\n");

    // Short result keeps full body while long results share remaining budget; N/A metadata dropped.
    const mixed = [exaBlock(1, 5_000, "Author: N/A"), exaBlock(2, 50), exaBlock(3, 5_000)].join(
      "\n\n",
    );
    const { text: shared } = await searchWithText("exa", mixed, { query: "q" });
    expect(shared).toContain(exaBlock(2, 50));
    expect(shared).not.toContain("Author: N/A");
    expect(shared).toContain("results 1, 3 shortened");

    // Tight budget degrades headers to Title + URL only and drops tiny body stubs.
    const fourLong = [1, 2, 3, 4].map((i) => exaBlock(i, 5_000)).join("\n\n");
    const { text: essentialOnly } = await searchWithText("exa", fourLong, {
      query: "q",
      contextMaxCharacters: 260,
    });
    for (const i of [1, 2, 3, 4]) {
      expect(essentialOnly).toContain(`Title: Result ${i}\nURL: https://example.com/${i}`);
    }
    expect(essentialOnly).not.toContain("Published Date");
    expect(essentialOnly).toContain("metadata other than Title and URL dropped");

    // Too small even for Title + URL falls back to a plain character cut.
    const { text: fallback } = await searchWithText("exa", fourLong, {
      query: "q",
      contextMaxCharacters: 50,
    });
    expect(fallback).toBe(`${fourLong.slice(0, 50)}\n\n[Search results cut at 50 characters]`);
  });
});
