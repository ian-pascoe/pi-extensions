import { readFile, rm } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import { dirname } from "node:path";
import { expectToolOutputMatches } from "@ian-pascoe/pi-utils/tool-testing";
import { Value } from "typebox/value";
import { afterEach, describe, expect, test } from "vite-plus/test";
import {
  createWebFetchTool,
  WEB_FETCH_MAX_RESPONSE_BYTES,
  WebFetchOutputSchema,
  type WebFetchToolOptions,
} from "../src/web-fetch.js";
import { WEB_TOOL_STRUCTURED_MAX_BYTES } from "../src/web-tool-output.js";
import { toToolContext } from "./tool-context.js";
import { createWebToolsTestRunner } from "./web-tools-test-harness.js";

type ServedResponse = {
  readonly body: string;
  readonly headers?: Readonly<Record<string, string>>;
  readonly status?: number;
};

type ServedRequest = {
  readonly headers: Readonly<Record<string, string | string[] | undefined>>;
  readonly path: string;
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
  respond: (request: ServedRequest) => ServedResponse | undefined,
): Promise<{ readonly baseUrl: string; readonly requests: ServedRequest[] }> {
  const requests: ServedRequest[] = [];
  const server = createServer((request, response) => {
    const servedRequest = { path: request.url ?? "", headers: request.headers };
    requests.push(servedRequest);
    const result = respond(servedRequest);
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

async function executeFetch(
  options: WebFetchToolOptions,
  parameters: {
    readonly url: string;
    readonly format?: "text" | "markdown" | "html";
    readonly timeout?: number;
    readonly offset?: number;
    readonly limit?: number;
  },
  signal?: AbortSignal,
) {
  const definition = createWebFetchTool(options);
  const runner = await createWebToolsTestRunner((pi) => pi.registerTool(definition));
  return definition.execute(
    "fetch-call",
    parameters,
    signal,
    undefined,
    toToolContext(runner.createContext()),
  );
}

function resultText(result: Awaited<ReturnType<typeof executeFetch>>): string {
  const part = result.content[0];
  if (part?.type !== "text") throw new Error("Expected text result");
  return part.text;
}

async function failureMessage(execution: Promise<unknown>): Promise<string> {
  try {
    await execution;
  } catch (error) {
    if (error instanceof Error) return error.message;
    throw error;
  }
  throw new Error("Expected Web Fetch to fail");
}

async function fetchHtmlPage(html: string, format: "markdown" | "text" | "html"): Promise<string> {
  const fetch: typeof globalThis.fetch = async () =>
    new Response(html, { headers: { "content-type": "text/html; charset=utf-8" } });
  return resultText(await executeFetch({ fetch }, { url: "https://example.com/page", format }));
}

describe("Web Fetch", () => {
  test("follows redirects, reports final URL, and validates outputSchema", async () => {
    const server = await startServer(({ path }) =>
      path === "/redirect"
        ? { body: "", status: 302, headers: { location: "/target" } }
        : { body: "redirected", headers: { "content-type": "text/plain" } },
    );
    const result = await executeFetch({}, { url: `${server.baseUrl}/redirect`, format: "text" });

    expectToolOutputMatches(createWebFetchTool(), result);
    expect(result.structuredContent).toEqual({
      url: `${server.baseUrl}/target`,
      content_type: "text/plain",
      format: "text",
      content: "redirected",
      truncated: false,
      structured_truncated: false,
    });
    expect(server.requests.map(({ path }) => path)).toEqual(["/redirect", "/target"]);
  });

  test("rejects non-HTTP schemes and unparseable URLs before transport", async () => {
    let calls = 0;
    const fetch: typeof globalThis.fetch = async () => {
      calls++;
      return new Response("unexpected");
    };
    await expect(executeFetch({ fetch }, { url: "file:///etc/passwd" })).rejects.toThrow(
      /unsupported URL scheme file:/,
    );
    await expect(executeFetch({ fetch }, { url: "not a url" })).rejects.toThrow(/invalid URL/);
    expect(calls).toBe(0);
  });

  test("sends format-weighted Accept headers and strips active elements from HTML", async () => {
    const html =
      "<h1>Hello</h1><script>bad()</script><p>world <strong>wide</strong></p><style>.bad{}</style>";
    const server = await startServer(() => ({
      body: html,
      headers: { "content-type": "Text/HTML; charset=utf-8" },
    }));

    const markdown = await executeFetch({}, { url: server.baseUrl, format: "markdown" });
    const text = await executeFetch({}, { url: server.baseUrl, format: "text" });
    const raw = await executeFetch({}, { url: server.baseUrl, format: "html" });

    expect(resultText(markdown)).toBe("# Hello\n\nworld **wide**");
    expect(resultText(text)).toBe("Hello\n\nworld wide");
    expect(resultText(raw)).toBe(html);
    expect(server.requests[0]?.headers.accept).toContain("text/markdown;q=1.0");
    expect(server.requests[1]?.headers.accept).toContain("text/plain;q=1.0");
    expect(server.requests[2]?.headers.accept).toContain("text/html;q=1.0");
  });

  test("accepts textual MIMEs, rejects binary MIMEs, and bounds server-controlled status/MIME text", async () => {
    const xmlFetch: typeof globalThis.fetch = async () =>
      new Response("<ok/>", { headers: { "content-type": "application/problem+xml" } });
    expect(
      resultText(await executeFetch({ fetch: xmlFetch }, { url: "https://example.com" })),
    ).toBe("<ok/>");

    const pdfFetch: typeof globalThis.fetch = async () =>
      new Response("binary", { headers: { "content-type": "application/pdf; charset=binary" } });
    await expect(
      executeFetch({ fetch: pdfFetch }, { url: "https://example.com/file" }),
    ).rejects.toThrow(/unsupported content type application\/pdf/);

    const hostile = "x".repeat(5_000);
    const statusFetch: typeof globalThis.fetch = async () =>
      new Response("no", { status: 404, statusText: hostile });
    expect(
      await failureMessage(executeFetch({ fetch: statusFetch }, { url: "https://example.com/a" })),
    ).not.toContain(hostile);

    const typeFetch: typeof globalThis.fetch = async () =>
      new Response("x", { headers: { "content-type": `application/${hostile}` } });
    const message = await failureMessage(
      executeFetch({ fetch: typeFetch }, { url: "https://example.com/b" }),
    );
    expect(message.length).toBeLessThan(400);
  });

  test("rejects declared and streamed bodies above 5 MiB and cancels overflow", async () => {
    let declaredCancelled = false;
    const declaredFetch: typeof globalThis.fetch = async () =>
      new Response(
        new ReadableStream<Uint8Array>({
          cancel() {
            declaredCancelled = true;
          },
        }),
        {
          headers: {
            "content-type": "text/plain",
            "content-length": String(WEB_FETCH_MAX_RESPONSE_BYTES + 1),
          },
        },
      );
    await expect(
      executeFetch({ fetch: declaredFetch }, { url: "https://example.com/declared" }),
    ).rejects.toThrow(/5 MiB limit/);
    expect(declaredCancelled).toBe(true);

    let streamedCancelled = false;
    const streamedFetch: typeof globalThis.fetch = async () =>
      new Response(
        new ReadableStream<Uint8Array>({
          pull(controller) {
            controller.enqueue(new Uint8Array(1024 * 1024));
          },
          cancel() {
            streamedCancelled = true;
          },
        }),
        { headers: { "content-type": "text/plain" } },
      );
    await expect(
      executeFetch({ fetch: streamedFetch }, { url: "https://example.com/streamed" }),
    ).rejects.toThrow(/5 MiB limit/);
    expect(streamedCancelled).toBe(true);
  });

  test("shares one deadline across exactly one Cloudflare challenge retry", async () => {
    let calls = 0;
    const signals: AbortSignal[] = [];
    const userAgents: string[] = [];
    const fetch: typeof globalThis.fetch = async (_input, init) => {
      calls++;
      if (init?.signal !== undefined && init.signal !== null) signals.push(init.signal);
      userAgents.push(new Headers(init?.headers).get("user-agent") ?? "");
      return calls === 1
        ? new Response("challenge", { status: 403, headers: { "cf-mitigated": "challenge" } })
        : new Response("ok", { headers: { "content-type": "text/plain" } });
    };

    const result = await executeFetch({ fetch }, { url: "https://example.com", format: "text" });
    expect(resultText(result)).toBe("ok");
    expect(userAgents).toEqual([expect.stringContaining("Mozilla/5.0"), "pi-web-tools"]);
    expect(signals).toHaveLength(2);
    expect(signals[0]).toBe(signals[1]);
  });

  test("does not retry ordinary 403 failures and never leaks URL userinfo", async () => {
    let calls = 0;
    const httpMessage = await failureMessage(
      executeFetch(
        {
          fetch: async () => {
            calls++;
            return new Response("forbidden", { status: 403 });
          },
        },
        { url: "https://user:password@example.com/private" },
      ),
    );
    expect(calls).toBe(1);
    expect(httpMessage).toContain("https://example.com/private");
    expect(httpMessage).not.toContain("password");

    const networkMessage = await failureMessage(
      executeFetch(
        {
          fetch: async () => {
            throw new TypeError("fetch failed", {
              cause: Object.assign(new Error("getaddrinfo user:password@example.com"), {
                code: "ENOTFOUND",
              }),
            });
          },
        },
        { url: "https://user:password@example.com/private" },
      ),
    );
    expect(networkMessage).not.toContain("password");
    expect(networkMessage).not.toContain("user:");
  });

  test("honors caller cancellation and custom timeouts", async () => {
    const server = await startServer(() => undefined);
    const controller = new AbortController();
    const cancelled = executeFetch(
      {},
      { url: `${server.baseUrl}/cancel`, format: "text" },
      controller.signal,
    );
    while (server.requests.length === 0)
      await new Promise((resolveDelay) => setTimeout(resolveDelay, 1));
    controller.abort();
    await expect(cancelled).rejects.toThrow(/request cancelled/);

    await expect(
      executeFetch({}, { url: `${server.baseUrl}/timeout`, format: "text", timeout: 0.01 }),
    ).rejects.toThrow(/timed out/);
  });

  test("extracts text from deeply nested HTML without stack overflow", async () => {
    const deeplyNestedHtml = `${"<div>".repeat(4_000)}content<script>omitted()</script>${"</div>".repeat(4_000)}`;
    expect(await fetchHtmlPage(deeplyNestedHtml, "text")).toBe("content");
  }, 15_000);

  test("maintains truncation invariants and UTF-8 boundary across small, >50 KiB, and >1 MiB pages", async () => {
    const cases = [
      { body: "tiny", truncated: false, structuredTruncated: false },
      { body: "word ".repeat(30_000), truncated: true, structuredTruncated: false },
      { body: `a${"é".repeat(700_000)}`, truncated: true, structuredTruncated: true },
    ] as const;

    for (const { body, truncated, structuredTruncated } of cases) {
      const fetch: typeof globalThis.fetch = async () =>
        new Response(body, { headers: { "content-type": "text/plain" } });
      const result = await executeFetch(
        { fetch },
        { url: "https://example.com/p", format: "text" },
      );
      const spill = result.details.truncation?.fullOutputPath;
      if (spill !== undefined) spillDirectories.push(dirname(spill));

      expectToolOutputMatches(createWebFetchTool(), result);
      const structured = Value.Parse(WebFetchOutputSchema, result.structuredContent);
      expect(structured.truncated).toBe(truncated);
      expect(structured.structured_truncated).toBe(structuredTruncated);
      expect(structured.full_output_path).toBe(spill);
      if (structuredTruncated) {
        expect(Buffer.byteLength(structured.content)).toBe(WEB_TOOL_STRUCTURED_MAX_BYTES - 1);
        expect(structured.content).not.toContain("\uFFFD");
        expect(body.startsWith(structured.content)).toBe(true);
      }
      if (spill !== undefined) expect(await readFile(spill, "utf8")).toBe(body);
    }
  });

  describe("line window", () => {
    const numbered = (count: number) =>
      Array.from({ length: count }, (_, index) => `line ${index + 1}`).join("\n");
    const fetchPlain =
      (body: string): typeof globalThis.fetch =>
      async () =>
        new Response(body, { headers: { "content-type": "text/plain" } });

    test("windows converted output with offset/limit, sets structured pagination fields, and rejects past-end offset", async () => {
      const html = `<html><body><main>${Array.from({ length: 20 }, (_, index) => `<p>para ${index + 1}</p>`).join("")}</main></body></html>`;
      const htmlFetch: typeof globalThis.fetch = async () =>
        new Response(html, { headers: { "content-type": "text/html" } });
      const whole = await executeFetch({ fetch: htmlFetch }, { url: "https://example.com/h" });
      const lines = resultText(whole).split("\n");
      const windowed = await executeFetch(
        { fetch: htmlFetch },
        { url: "https://example.com/h", offset: 3, limit: 4 },
      );

      expectToolOutputMatches(createWebFetchTool(), windowed);
      expect(Value.Parse(WebFetchOutputSchema, windowed.structuredContent)).toMatchObject({
        content: lines.slice(2, 6).join("\n"),
        total_lines: lines.length,
        next_offset: 7,
      });
      expect(whole.structuredContent).not.toHaveProperty("total_lines");
      expect(whole.structuredContent).not.toHaveProperty("next_offset");

      const toEnd = await executeFetch(
        { fetch: fetchPlain(numbered(10)) },
        { url: "https://example.com/w", format: "text", offset: 8 },
      );
      expect(toEnd.structuredContent).toMatchObject({ total_lines: 10 });
      expect(toEnd.structuredContent).not.toHaveProperty("next_offset");

      await expect(
        executeFetch(
          { fetch: fetchPlain(numbered(10)) },
          { url: "https://example.com/w", format: "text", offset: 11 },
        ),
      ).rejects.toThrow(/beyond end of content/);
    });

    test("pages through a multi-budget document via continuation offsets without skipping or duplicating lines", async () => {
      const page = numbered(5_000);
      const seen: number[] = [];
      let offset: number | undefined;
      for (let pass = 0; pass < 10; pass++) {
        const result = await executeFetch(
          { fetch: fetchPlain(page) },
          offset === undefined
            ? { url: "https://example.com/w", format: "text" }
            : { url: "https://example.com/w", format: "text", offset },
        );
        const spill = result.details.truncation?.fullOutputPath;
        if (spill !== undefined) spillDirectories.push(dirname(spill));
        const visible = resultText(result);
        expect(visible.split("\n").length).toBeLessThanOrEqual(2_000);
        expect(Buffer.byteLength(visible)).toBeLessThanOrEqual(50 * 1024);
        seen.push(
          ...visible
            .split("\n")
            .filter((line) => /^line \d+$/.test(line))
            .map((line) => Number(line.slice(5))),
        );
        const match = /Use offset=(\d+) to continue/.exec(visible);
        if (match === null) break;
        offset = Number(match[1]);
      }
      expect(seen).toEqual(Array.from({ length: 5_000 }, (_, index) => index + 1));
    });

    test("omits next_offset when structuredContent is cut at 1 MiB", async () => {
      const page = Array.from({ length: 40_000 }, (_, index) => `${"é".repeat(30)} ${index}`).join(
        "\n",
      );
      const result = await executeFetch(
        { fetch: fetchPlain(page) },
        { url: "https://example.com/w", format: "text", limit: 39_000 },
      );
      const spill = result.details.truncation?.fullOutputPath;
      if (spill !== undefined) spillDirectories.push(dirname(spill));
      expect(result.structuredContent).toMatchObject({
        structured_truncated: true,
        total_lines: 40_000,
      });
      expect(result.structuredContent).not.toHaveProperty("next_offset");
    });
  });

  test("re-indents JSON in text/markdown without altering precision, leaving html/non-JSON/invalid JSON unchanged", async () => {
    const minified = '{"id":12345678901234567890,"items":[1,2]}';
    const jsonFetch =
      (body: string, contentType: string): typeof globalThis.fetch =>
      async () =>
        new Response(body, { headers: { "content-type": contentType } });

    const pretty = await executeFetch(
      { fetch: jsonFetch(minified, "Application/LD+JSON") },
      { url: "https://example.com/j", format: "markdown" },
    );
    expect(resultText(pretty)).toBe(
      '{\n  "id": 12345678901234567890,\n  "items": [\n    1,\n    2\n  ]\n}',
    );
    expect(
      resultText(
        await executeFetch(
          { fetch: jsonFetch(minified, "application/json") },
          { url: "https://example.com/j", format: "html" },
        ),
      ),
    ).toBe(minified);
    expect(
      resultText(
        await executeFetch(
          { fetch: jsonFetch('callback({"a":1})', "application/json") },
          { url: "https://example.com/j", format: "text" },
        ),
      ),
    ).toBe('callback({"a":1})');
  });

  describe("HTML main content", () => {
    test("extracts <main>/[role=main] without chrome, strips main-header widgets, keeps article bylines, and notes large drops", async () => {
      const links = Array.from({ length: 120 }, (_, i) => `<a href="/${i}">Nav item ${i}</a>`).join(
        " ",
      );
      const html = `<html><head><title>Tom &amp; Jerry</title></head><body>
        <nav>${links}</nav>
        <main><header><h1>Page Title</h1><div class="widgets">Widgets</div></header>
        <div role="navigation">InPageNav</div>
        <article><header><h2>Post</h2><p>By Ada</p></header><p>Body text.</p></article></main>
        <aside>Sidebar</aside><footer>Footer</footer></body></html>`;

      const output = await fetchHtmlPage(html, "markdown");
      expect(output).toContain("# Tom & Jerry");
      expect(output).toContain("Page Title");
      expect(output).toContain("By Ada");
      expect(output).toContain("Body text.");
      for (const dropped of ["Nav item 0", "Widgets", "InPageNav", "Sidebar", "Footer"]) {
        expect(output).not.toContain(dropped);
      }
      expect(output).toMatch(/\d+% of page text/);

      const deduped = await fetchHtmlPage(
        `<html><head><title>Foo_bar</title></head><body><nav>Nav</nav><div role="main"><h1>Foo_bar</h1><p>Body.</p></div></body></html>`,
        "markdown",
      );
      expect(deduped.match(/Foo\\?_bar/g)).toHaveLength(1);
    });

    test("falls back to a single non-chrome <article> or strips page chrome while preserving section headers", async () => {
      const singleArticle = `<html><body><nav>Nav</nav><article><h2>Post</h2><p>Body.</p></article><footer>Foot</footer></body></html>`;
      const articleOut = await fetchHtmlPage(singleArticle, "markdown");
      expect(articleOut).toContain("Body.");
      expect(articleOut).not.toContain("Nav");

      const sidebarCardAndSection = `<html><body><aside><article>SidebarCard</article></aside>
        <header>SiteHeader</header><section><header>SectionHeading</header><p>Real body.</p></section>
        <footer>SiteFooter</footer></body></html>`;
      const fallbackOut = await fetchHtmlPage(sidebarCardAndSection, "markdown");
      expect(fallbackOut).toContain("SectionHeading");
      expect(fallbackOut).toContain("Real body.");
      expect(fallbackOut).not.toContain("SidebarCard");
      expect(fallbackOut).not.toContain("SiteHeader");
      expect(fallbackOut).not.toContain("SiteFooter");
    });

    test("keeps content when chrome heuristics would drop most text or encounter hidden/unclosed tags", async () => {
      const longSpec = Array.from(
        { length: 40 },
        (_, i) => `<p>Specification paragraph ${i} body text.</p>`,
      ).join("");
      const roleNavContent = `<html><body><div role="navigation">SidebarToc</div><div role="navigation">${longSpec}</div><footer>Foot</footer></body></html>`;
      const specOut = await fetchHtmlPage(roleNavContent, "markdown");
      expect(specOut).toContain("Specification paragraph 39");
      expect(specOut).not.toContain("SidebarToc");

      const hiddenMain = `<html><body><nav>Nav</nav><template><main>Hidden</main></template><script>var s = "</main>";</script><p>Visible.</p></body></html>`;
      const hiddenOut = await fetchHtmlPage(hiddenMain, "text");
      expect(hiddenOut).toContain("Visible.");
      expect(hiddenOut).not.toContain("Hidden");

      expect(await fetchHtmlPage("<body><nav>Open<p>Real content", "text")).toContain(
        "Real content",
      );
    });

    test("extracts plain text with block separation and preserved <pre> whitespace", async () => {
      const html =
        "<p>Intro</p><table><tr><td>a</td><td>b</td></tr></table><pre>line one  \n\n\nline two   </pre><p>Outro</p>";
      expect(await fetchHtmlPage(html, "text")).toBe(
        "Intro\n\na b\n\nline one  \n\n\nline two   \n\nOutro",
      );
    });
  });
});
