import { CURSOR_MARKER } from "@earendil-works/pi-tui";
import { describe, expect, it, vi } from "vite-plus/test";
import { CTRL_R, ENTER, ESC, createVimEditor } from "./vim-pi-fixture.js";

function textWithCursor(editor: { getText(): string; getCursor(): { line: number; col: number } }) {
  const lines = editor.getText().split("\n");
  const { line, col } = editor.getCursor();
  const current = lines[line] ?? "";
  lines[line] = `${current.slice(0, col)}|${current.slice(col)}`;
  return lines.join("\n");
}

describe("VimEditor", () => {
  it("handles normal-mode submit, disableSubmit, and r<CR> without backslash-Enter distortion", () => {
    const { editor, type } = createVimEditor();
    const submitted: string[] = [];
    editor.onSubmit = (text) => submitted.push(text);

    type("ab\\c", ESC, "h", ENTER);
    expect(submitted).toEqual(["ab\\c"]);
    expect(editor.getModeLabel()).toBe("INSERT");

    type("ab", ESC, "0r", ENTER);
    expect(submitted).toHaveLength(1);
    expect(editor.getText()).toBe("\nb");

    editor.disableSubmit = true;
    type(ENTER);
    expect(submitted).toHaveLength(1);
  });

  it("groups Vim edits and insert sessions into single Pi undo steps", () => {
    const { editor, type } = createVimEditor();
    type("one two three", ESC, "0dwcwX y z", ESC);
    expect(editor.getText()).toBe("X y z three");
    type("u");
    expect(editor.getText()).toBe("two three");
    type("u");
    expect(editor.getText()).toBe("one two three");
    type("2", CTRL_R);
    expect(editor.getText()).toBe("X y z three");

    const session = createVimEditor();
    session.type("abc", ESC, "x", "i", "\x1f", "\x1f", "\x1f", "\x1f", "q w e", ESC, "u");
    expect(session.editor.getText()).toBe("");
  });

  it("routes Escape across autocomplete, pending operators, interrupt bindings, and extension shortcuts", async () => {
    const { editor, type } = createVimEditor();
    const onEscape = vi.fn();
    editor.onEscape = onEscape;
    editor.setAutocompleteProvider({
      getSuggestions: async () => ({ items: [{ value: "tree", label: "tree" }], prefix: "/" }),
      applyCompletion: (lines, cursorLine, cursorCol) => ({ lines, cursorLine, cursorCol }),
    });
    type("/");
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(editor.isShowingAutocomplete()).toBe(true);
    type(ESC);
    expect(editor.isShowingAutocomplete()).toBe(false);
    expect(editor.getModeLabel()).toBe("NORMAL");
    expect(onEscape).not.toHaveBeenCalled();

    type("d", ESC);
    expect(onEscape).not.toHaveBeenCalled();
    type(ESC);
    expect(onEscape).toHaveBeenCalledTimes(1);

    editor.onExtensionShortcut = (data) => data === "x";
    type("dx");
    expect(editor.getText()).toBe("/");

    const rebound = createVimEditor(["tree"], { "app.interrupt": "ctrl+\\" });
    const reboundEscape = vi.fn();
    rebound.editor.onEscape = reboundEscape;
    rebound.type("abc", ESC, ESC, "d", "\x1c");
    expect(reboundEscape).toHaveBeenCalledTimes(1);
    expect(rebound.editor.getModeLabel()).toBe("NORMAL");
  });

  it("navigates prompt history on boundary lines and clamps host insertions in normal mode", () => {
    const { editor, type } = createVimEditor();
    editor.addToHistory("older");
    editor.addToHistory("newer");
    type("draft", ESC, "kk2j");
    expect(editor.getText()).toBe("draft");
    expect(editor.getModeLabel()).toBe("NORMAL");

    editor.insertTextAtCursor("[image]");
    expect(editor.getCursor().col).toBeLessThan(editor.getText().length);
  });

  it("handles bracketed paste boundaries and expands paste markers on clipboard yank", () => {
    const { editor, host, type } = createVimEditor();
    type("abc", ESC);
    editor.handleInput("\x1b[200~dd");
    editor.handleInput("xx\x1b[201~x");
    expect(editor.getText()).toBe("ab");

    editor.handleInput("\x1b[200~never ends");
    type("x", ESC, ESC, "x");
    expect(editor.getText()).toBe("a");

    type(":");
    editor.handleInput("\x1b[200~q!\nrm -rf\x1b[201~");
    expect(editor.getModeLabel()).toBe("EX :q!_");
    expect(host.quit).not.toHaveBeenCalled();
    type(ESC);

    const pasted = createVimEditor();
    pasted.type("a");
    pasted.editor.handleInput(`\x1b[200~${"line\n".repeat(12)}\x1b[201~`);
    pasted.type("b", ESC, "yydd");
    expect(pasted.host.copy).toHaveBeenCalledExactlyOnceWith(`a${"line\n".repeat(12)}b\n`);
  });

  it("dispatches ex commands through submit and restores the draft across async completion", async () => {
    const { editor, type } = createVimEditor(["tree"]);
    const seen: string[] = [];
    let release = () => {};
    const done = new Promise<void>((resolve) => {
      release = resolve;
    });
    editor.onSubmit = async (text) => {
      seen.push(text);
      await done;
      editor.setText("");
    };
    type("my draft", ESC, "bdw", ":tree", ENTER);
    expect(seen).toEqual(["/tree"]);
    expect(textWithCursor(editor)).toBe("my| ");
    release();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(textWithCursor(editor)).toBe("my| ");
    expect(editor.getModeLabel()).toBe("NORMAL");
    type("u");
    expect(editor.getText()).toBe("my draft");
  });

  it("highlights scrolled visual rows, switches hardware cursor shape, and restores once", () => {
    const { editor, terminal, tui, type } = createVimEditor();
    editor.render(40);
    expect(terminal.writes).toEqual(["\x1b[5 q"]);

    editor.setText(Array.from({ length: 20 }, (_, index) => `line ${index}`).join("\n"));
    type(ESC);
    editor.render(40);
    expect(terminal.writes).toEqual(["\x1b[5 q", "\x1b[1 q"]);

    type("kV");
    const rows = editor.render(40).slice(1, -1);
    expect(rows.map((row) => row.includes("\x1b[7m"))).toEqual([
      false,
      false,
      false,
      false,
      false,
      false,
      false,
      true,
      false,
    ]);
    expect(rows[7]?.replace(CURSOR_MARKER, "")).toContain("line 18");

    editor.restoreTerminalCursor({ reason: "quit" });
    editor.restoreTerminalCursor();
    expect(terminal.writes.slice(-2)).toEqual(["\x1b[0 q", "\x1b[?25h"]);
    expect(tui.getShowHardwareCursor()).toBe(true);
  });
});
