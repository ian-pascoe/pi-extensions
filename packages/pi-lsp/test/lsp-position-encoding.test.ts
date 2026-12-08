import { expect, test } from "vite-plus/test";
import { LspInputError } from "../src/lsp-input-error.js";
import {
  convertLspCodePointPosition,
  convertLspProtocolPosition,
  convertLspResultPosition,
  documentLines,
} from "../src/lsp-position-encoding.js";

test("round-trips one-based code-point positions across UTF-8, UTF-16, and UTF-32", () => {
  const text = "a😀é\nβ";

  for (const [encoding, expectedChar] of [
    ["utf-8", 5],
    ["utf-16", 3],
    ["utf-32", 2],
  ] as const) {
    const protocol = convertLspCodePointPosition(text, { line: 1, character: 3 }, encoding);
    expect(protocol).toEqual({ line: 0, character: expectedChar });
    expect(convertLspProtocolPosition(text, protocol, encoding)).toEqual({
      line: 1,
      character: 3,
    });
  }

  expect(() => convertLspCodePointPosition(text, { line: 4, character: 1 }, "utf-16")).toThrow(
    LspInputError,
  );
  expect(() => convertLspProtocolPosition(text, { line: 0, character: 2 }, "utf-16")).toThrow(
    "splits a Unicode character",
  );
  expect(() => convertLspProtocolPosition(text, { line: 0, character: 2 }, "utf-8")).toThrow(
    "splits a Unicode character",
  );
});

test("clamps end-of-line sentinels and snaps split-character result positions without inverting ranges", () => {
  const lines = documentLines("😀😀");

  expect(convertLspResultPosition(lines, { line: 0, character: 2147483647 }, "utf-16")).toEqual({
    position: { line: 1, character: 3 },
    stale: false,
  });
  expect(convertLspResultPosition(lines, { line: 0, character: 5 }, "utf-8")).toEqual({
    position: { line: 1, character: 2 },
    stale: true,
  });
  expect(convertLspResultPosition(lines, { line: 0, character: 20 }, "utf-8")).toEqual({
    position: { line: 1, character: 3 },
    stale: false,
  });
  expect(convertLspResultPosition(lines, { line: 7, character: 3 }, "utf-16")).toEqual({
    position: { line: 8, character: 4 },
    stale: true,
  });
});
