import { describe, expect, it } from "vite-plus/test";
import { paintHighlights, paintRow } from "../src/vim/row-paint.js";
import { VimHarness, vim } from "./vim-harness.js";

describe("VimEngine", () => {
  it.each([
    ["count multiplication", "|one two three four", "2d2w", "|"],
    ["cw keeps trailing whitespace", "|one two", "cwX<Esc>", "|X two"],
    ["cw on whitespace deletes it", "one| two", "cwX<Esc>", "one|Xtwo"],
    ["linewise delete", "a\n|b\nc", "dd", "a\n|c"],
    ["paragraph delete", "|para one\npara two\n\nnext", "d}", "|\nnext"],
    ["nested text object with count", "f(a, (b|), c)", "d2i(", "f(|)"],
    ["escaped quote text object", 'x "a\\"|b" y', 'di"', 'x "|" y'],
    ["multiline block text object", "if (x) {\n  fo|o\n  bar\n}", "di{", "if (x) {\n|}"],
    ["paragraph text object", "a\n|b\nc\n\nd", "dap", "|d"],
    ["empty pair change enters insert", 'say "|" now', 'ci"X<Esc>', 'say "|X" now'],
    ["search operator motion", "one |two three", "d/thr<CR>", "one |three"],
    [
      "preferred column across short lines",
      "hel|lo\nab\nhello world",
      "$jj",
      "hello\nab\nhello worl|d",
    ],
    ["join strips leading indent and paren spacing", "|a\n   b\n)c", "JJ", "a b|)c"],
    ["counted insert", "|a", "2ox<Esc>", "a\nx\n|x"],
  ])("handles %s", (_label, source, keys, expected) => {
    expect(vim(source, keys)).toBe(expected);
  });

  it("aborts a change when its motion or text object fails", () => {
    for (const keys of ["ct;", "c/zz<CR>", "ci(", 'ci"']) {
      const harness = new VimHarness("ab|c d").type(keys);
      expect(harness.mode).toBe("normal");
      expect(harness.text).toBe("ab|c d");
    }
  });

  it("searches with wrap-around, word search, and incremental highlights", () => {
    expect(vim("|foo bar foo bar", "/bar<CR>nn")).toBe("foo |bar foo bar");
    expect(vim("|foo foobar foo", "*#")).toBe("|foo foobar foo");
    const harness = new VimHarness("|foo bar foo").type("/foo");
    expect(harness.engine.highlights(harness.model)).toEqual([
      { line: 0, from: 0, to: 3 },
      { line: 0, from: 8, to: 11 },
    ]);
    harness.type("<Esc>/zz<CR>");
    expect(harness.effects).toContainEqual({
      kind: "notify",
      message: "Pattern not found: zz",
      level: "info",
    });
  });

  it("handles registers, charwise vs linewise put, and yank effects", () => {
    expect(vim("|one two", "ywP")).toBe("one| one two");
    expect(vim("|one\ntwo", "v$yjp")).toBe("one\ntwo\n|one");
    expect(vim("|one two", "yiwwviwp0P")).toBe("tw|oone one");
    expect(vim("|ab\ncd", "vj$dp")).toBe("|ab\ncd");

    const yanks = (source: string, keys: string) =>
      new VimHarness(source).type(keys).effects.filter((effect) => effect.kind === "yank");
    expect(yanks("|a\nb", "yj")).toEqual([{ kind: "yank", text: "a\nb\n" }]);
    expect(yanks("|abc def", "dwxcwX<Esc>")).toEqual([]);
  });

  it("switches visual modes, tracks gv, and highlights across lines", () => {
    const harness = new VimHarness("a|bc\n\ndef").type("vjj");
    expect(harness.engine.highlights(harness.model)).toEqual([
      { line: 0, from: 1, to: 4 },
      { line: 1, from: 0, to: 1 },
      { line: 2, from: 0, to: 2 },
    ]);
    harness.type("V");
    expect(harness.engine.highlights(harness.model)).toEqual([
      { line: 0, from: 0, to: 3 },
      { line: 1, from: 0, to: 1 },
      { line: 2, from: 0, to: 3 },
    ]);
    expect(vim("|one two", "vlohd")).toBe("|e two");
    const reselect = new VimHarness("|one two").type("vl<Esc>$gv");
    expect(reselect.mode).toBe("visual");
    expect(reselect.engine.highlights(reselect.model)).toEqual([{ line: 0, from: 0, to: 2 }]);
  });

  it("repeats edits with dot including count overrides, backspace, and visual changes", () => {
    expect(vim("|a b c d", "dw2.")).toBe("|d");
    expect(vim("|abc\nabc", "Axy<BS>z<Esc>j0.")).toBe("abcxz\nabcx|z");
    expect(vim("|one two three", "vecX<Esc>w.")).toBe("X |X three");
    expect(vim("|a b c", "xwyw.")).toBe(" | c");
    expect(new VimHarness("|", "insert").type("hi<Esc>.").text).toBe("hh|ii");
  });

  it("restores overwritten characters in replace mode and manages undo/redo", () => {
    const harness = new VimHarness("|abcd").type("Rxy<BS>zzzz<Esc>");
    expect(harness.text).toBe("xzzz|z");
    harness.type("u");
    expect(harness.text).toBe("|abcd");
    expect(vim("|a b c", "dwdw2u<C-r>")).toBe("|b c");
    expect(vim("|a b c", "dwux<C-r>")).toBe("| b c");
  });

  it("dispatches ex commands, blocks quit on unsent drafts, and edits the ex line", () => {
    const run = (source: string, keys: string) => new VimHarness(source).type(keys).effects;
    expect(run("|draft", ":q<CR>")).toEqual([
      {
        kind: "notify",
        message: "The prompt has unsent text; use :q! to quit anyway.",
        level: "warning",
      },
    ]);
    expect(run("|draft", ":qa!<CR>")).toEqual([{ kind: "quit" }]);
    expect(run("|", ":!ls -la<CR>")).toEqual([{ kind: "dispatch", text: "!ls -la" }]);
    expect(run("|", ":model   opus 4<CR>")).toEqual([{ kind: "dispatch", text: "/model opus 4" }]);
    expect(run("|", ":wq<CR>")).toEqual([
      { kind: "notify", message: "Unsupported ex command: wq", level: "warning" },
    ]);

    const ex = new VimHarness("|").type(":q<BS><BS>");
    expect(ex.mode).toBe("normal");
  });

  it("treats known paste markers and unicode graphemes as atomic characters", () => {
    const marker = "[paste #1 +12 lines]";
    const withMarker = (source: string, keys: string) => {
      const harness = new VimHarness(source);
      harness.pastes = new Set([1]);
      return harness.type(keys).text;
    };
    expect(withMarker(`|x${marker}y`, "ll")).toBe(`x${marker}|y`);
    expect(withMarker(`|x${marker}y`, "ldi[")).toBe("x|y");
    expect(withMarker(`|x${marker}y`, "gUU")).toBe(`|X${marker}Y`);
    expect(vim(`|x${marker}`, "lx")).toBe("x|paste #1 +12 lines]");
    expect(vim("|é👍🏽x", "llx")).toBe("é|👍🏽");
    expect(vim("é|👍🏽x", "x")).toBe("é|x");
  });

  it("paints highlights without cancelling cursors or overflowing wrapped rows", () => {
    for (const cursor of ["\x1b[7mc\x1b[0m", "\x1b_pi:fc\x07c\x1b_pi:/fc\x07"]) {
      expect(paintRow(`ab${cursor}d`, [{ from: 0, to: 2 }])).toBe(`\x1b[7mab${cursor}d`);
      expect(paintRow(`ab${cursor}d`, [{ from: 1, to: 4 }])).toBe(
        `a\x1b[7mb${cursor}\x1b[7md\x1b[27m`,
      );
    }

    const rendered = ["top", "aaaa bbbb  ", "cccc dddd  ", "bottom"];
    paintHighlights(
      rendered,
      {
        rows: [
          { line: 0, startCol: 0, length: 10 },
          { line: 0, startCol: 10, length: 9 },
        ],
        scrollOffset: 0,
        visibleCount: 2,
        paddingX: 0,
      },
      [{ line: 0, from: 0, to: 20 }],
    );
    expect(rendered[1]).toBe("\x1b[7maaaa bbbb \x1b[27m ");
    expect(rendered[2]).toBe("\x1b[7mcccc dddd \x1b[27m ");
  });
});
