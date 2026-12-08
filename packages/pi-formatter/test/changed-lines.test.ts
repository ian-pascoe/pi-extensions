import { describe, expect, test } from "vite-plus/test";
import { describeChangedLines, diffChangedLines } from "../src/changed-lines.js";

describe("changed-lines", () => {
  test.each([
    ["identical content", "a\nb\n", "a\nb\n", undefined],
    ["span across changed lines", "a\nb\nc\nd\ne\n", "a\nB\nc\nD\ne\n", "lines 2–4 changed"],
    ["CRLF rewritten to LF", "a\r\nb\r\n", "a\nb\n", "lines 1–2 changed"],
    ["removed lines in middle", "a\nx\ny\nb\n", "a\nb\n", "lines removed after line 1"],
    ["emptied file", "a\n", "", "all lines removed"],
  ])("describes %s", (_name, before, after, expected) => {
    expect(describeChangedLines(before, after)).toBe(expected);
  });

  test("splits distant changes into separate hunks with at most 3 context lines", () => {
    expect(diffChangedLines("a\n1\n2\n3\n4\n5\n6\n7\nb\n", "A\n1\n2\n3\n4\n5\n6\n7\nB\n")).toEqual([
      "@@ -1,4 +1,4 @@",
      "-a",
      "+A",
      " 1",
      " 2",
      " 3",
      "@@ -6,4 +6,4 @@",
      " 5",
      " 6",
      " 7",
      "-b",
      "+B",
    ]);
  });

  test("rebuilds arbitrary formatted files from unified diff hunks and bails out on huge rewrites", () => {
    let seed = 7;
    const random = (limit: number): number => {
      seed = (seed * 1_103_515_245 + 12_345) % 2_147_483_648;
      return seed % limit;
    };
    for (let round = 0; round < 50; round++) {
      const before = Array.from({ length: random(20) }, () => `${random(6)}\n`);
      const after = Array.from({ length: random(20) }, () => `${random(6)}\n`);
      if (random(4) === 0 && after.length > 0) after[after.length - 1] = "tail";
      const diff = diffChangedLines(before.join(""), after.join(""));
      if (before.join("") === after.join("")) continue;
      expect(diff).toBeDefined();
      expect(applyHunks(before, diff ?? [])).toEqual(after);
    }

    const largeBefore = Array.from({ length: 2_000 }, (_value, index) => `a${index}\n`).join("");
    const largeAfter = Array.from({ length: 2_000 }, (_value, index) => `b${index}\n`).join("");
    expect(diffChangedLines(largeBefore, largeAfter)).toBeUndefined();
  });
});

function applyHunks(before: readonly string[], diff: readonly string[]): string[] {
  const result: string[] = [];
  let next = 0;
  let previous: string | undefined;
  for (const line of diff) {
    const header = /^@@ -(\d+)(?:,(\d+))? \+\d+(?:,\d+)? @@$/.exec(line);
    if (header !== null) {
      const start = Number(header[1]);
      const count = header[2] === undefined ? 1 : Number(header[2]);
      const target = count === 0 ? start : start - 1;
      result.push(...before.slice(next, target));
      next = target;
      continue;
    }
    if (line.startsWith("\\")) {
      if (previous === "+") result[result.length - 1] = (result.at(-1) ?? "").replace(/\n$/, "");
      continue;
    }
    const text = `${line.slice(1)}\n`;
    if (line.startsWith(" ")) {
      result.push(before[next] ?? text);
      next++;
    } else if (line.startsWith("-")) next++;
    else result.push(text);
    previous = line[0];
  }
  result.push(...before.slice(next));
  return result;
}
