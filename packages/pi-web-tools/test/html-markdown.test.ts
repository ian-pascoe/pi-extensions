import TurndownService from "turndown";
import { describe, expect, test } from "vite-plus/test";
import { convertHtmlInChunks, type HtmlChunkLimits } from "../src/html-markdown.js";

function turndown(html: string): string {
  return new TurndownService({
    headingStyle: "atx",
    bulletListMarker: "-",
    codeBlockStyle: "fenced",
  }).turndown(html);
}

const NO_TEXT = (): string => {
  throw new Error("plain-text backstop must not run");
};

const SMALL: HtmlChunkLimits = {
  directBytes: 300,
  groupSize: 5,
  groupBytes: 600,
  atomicBytes: Number.MAX_SAFE_INTEGER,
};

function blocks(count: number): string {
  return Array.from({ length: count }, (_, index) =>
    index % 7 === 0
      ? `<h2>Heading ${index}</h2>`
      : `<p>Paragraph <em>${index}</em> with <a href="/x">a link</a>.</p>`,
  ).join("\n");
}

function expectSameAsOneConversion(html: string, limits: HtmlChunkLimits = SMALL): void {
  expect(convertHtmlInChunks(html, turndown, NO_TEXT, limits)).toBe(turndown(html));
}

describe("convertHtmlInChunks", () => {
  test("matches single-pass Turndown across containers, long lists, inline runs, and malformed HTML", () => {
    const items = Array.from(
      { length: 80 },
      (_, index) => `<li>item ${index}<ul><li>sub</li></ul></li>`,
    ).join("");
    const inline = Array.from({ length: 120 }, (_, index) => `<b>${index}</b> `).join("");
    for (const html of [
      `<main><div id="a">${blocks(80)}</div><section>text ${inline}<div>${blocks(30)}</div></section></main>`,
      `<main><ul>${items}</ul></main><p>after</p>`,
      "</div><p>unclosed<p>two",
    ]) {
      expectSameAsOneConversion(html);
    }
  });

  test("keeps <ol> numbering continuous across chunks and honors start and reversed", () => {
    const items = Array.from({ length: 120 }, (_, index) => `<li>step ${index}</li>`).join("");
    for (const open of ['<ol start="7">', "<ol reversed>"]) {
      expectSameAsOneConversion(`${open}${items}</ol>`);
    }
  });

  test("strips scripts/styles/templates before measuring atomic size, and falls back to plain text when visible content still exceeds it", () => {
    const visible = `<p>See <a href="/raw">Raw</a>.</p>${blocks(6)}`;
    const hidden = `<script type="application/json">${"x".repeat(5000)}</script><style>${".y{}".repeat(1000)}</style><template>${"<b>t</b>".repeat(500)}</template>`;
    const converted = convertHtmlInChunks(
      `<main><react-app>${visible}${hidden}</react-app></main>`,
      turndown,
      NO_TEXT,
      { ...SMALL, atomicBytes: 1000 },
    );
    expect(converted).toBe(turndown(visible));

    const hugeVisible = Array.from({ length: 100 }, (_, index) => `<p>visible ${index}</p>`).join(
      "",
    );
    const fallback = convertHtmlInChunks(
      `<p>before</p><table>${hugeVisible}<script>${"x".repeat(5000)}</script></table><p>after</p>`,
      turndown,
      (html) => (html.includes("<script") ? "SCRIPT KEPT" : "PLAIN"),
      { ...SMALL, atomicBytes: 1000 },
    );
    expect(fallback).toBe("before\n\nPLAIN\n\nafter");
  });

  test("does not cut unclosed scripts, escaped </script> tags, or <noscript> fallback", () => {
    for (const html of [
      `<p>a <noscript><a href="/x">fallback</a></noscript></p>${blocks(40)}`,
      "<p>kept</p><script>never closed",
      `<p>kept</p><script>var s = "<!--<script>"; </script> leaked </script><p>after</p>`,
    ]) {
      expectSameAsOneConversion(html);
    }
  });
});
