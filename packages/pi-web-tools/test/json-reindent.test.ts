import { describe, expect, test } from "vite-plus/test";
import { JSON_REINDENT_MAX_BYTES, reindentJson } from "../src/json-reindent.js";

describe("reindentJson", () => {
  test("re-indents nested JSON while preserving exact number and string tokens", () => {
    const source =
      '{\r\n\t"id":12345678901234567890,"f":1.0,"n":-0,"empty":{},"arr":[1,true,null,[]],"s":"caf\\u00e9 \\"q\\" 😀 { [ , : }"\t}\n';
    expect(reindentJson(source)).toBe(
      [
        "{",
        '  "id": 12345678901234567890,',
        '  "f": 1.0,',
        '  "n": -0,',
        '  "empty": {},',
        '  "arr": [',
        "    1,",
        "    true,",
        "    null,",
        "    []",
        "  ],",
        '  "s": "caf\\u00e9 \\"q\\" 😀 { [ , : }"',
        "}",
      ].join("\n"),
    );
  });

  test.each([
    ["trailing comma", "[1,2,]"],
    ["trailing data", '{"a":1} {"b":2}'],
    ["invalid number", "[01]"],
    ["raw control character or bad escape", '["a\tb"]'],
    ["mismatched close", "[1}"],
  ])("returns undefined for invalid JSON (%s)", (_branch, source) => {
    expect(reindentJson(source)).toBeUndefined();
  });

  test("enforces the UTF-8 byte cap and handles deep nesting without stack overflow", () => {
    const characters = JSON_REINDENT_MAX_BYTES / 2 + 1;
    expect(reindentJson(`["${"é".repeat(characters)}"]`)).toBeUndefined();
    const depth = 200_000;
    expect(reindentJson(`${"[".repeat(depth)}${"]".repeat(depth)}`)).toBeUndefined();
  });
});
