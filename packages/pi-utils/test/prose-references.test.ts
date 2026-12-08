import { type AutocompleteProvider } from "@earendil-works/pi-tui";
import { describe, expect, it } from "vite-plus/test";
import {
  findProseReferencePrefix,
  replaceProseReferences,
  stackProseReferenceAutocomplete,
} from "../src/prose-references.js";

const partialName = "[^\\s$[\\]()`*~<>]*";
const catalogue = new Map([
  ["review", "/skills/review/SKILL.md"],
  ["test-first", "/skills/test-first/SKILL.md"],
  ["a|b", "/skills/pipe/SKILL.md"],
]);
const names = [...catalogue.keys()]
  .sort((left, right) => right.length - left.length)
  .map((name) => name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))
  .join("|");

const link = (name: string): string => `[$${name}](${catalogue.get(name) ?? ""})`;
const replace = (text: string): string =>
  replaceProseReferences(text, {
    sigil: "$",
    name: names,
    resolve: (name) => {
      const path = catalogue.get(name);
      return path === undefined ? undefined : `[$${name}](${path})`;
    },
  });
const prefixAt = (text: string, cursor: number): string | null =>
  findProseReferencePrefix(text, cursor, { sigil: "$", partialName });

describe("prose references", () => {
  it("protects code spans, fenced/indented/nested code, links, escapes, and token boundaries", () => {
    const literal = [
      "`$review` ``a `$review` b`` [$review](/docs) ![$review](/img) <https://x/$review>",
      "```ts\r\n$review\r\n```\r\n\r\n    $review\r\n\t$review",
      "> ```\r\n> $review",
      "[guide]: /$review",
      String.raw`\$review \$$review \_$review $review\_x $unknown $review-extra $review.extra`,
    ].join("\r\n\r\n");
    const result = replace(
      `${literal}\r\n\r\n**$review** and _$test-first_ and ${String.raw`\\$review`}.`,
    );
    expect(result).toBe(
      `${literal}\r\n\r\n**${link("review")}** and _${link("test-first")}_ and ${String.raw`\\`}${link("review")}.`,
    );
    expect(replace(result)).toBe(result);
  });

  it("projects container prefixes, tab-expanded lists, block-local links, and escaped table pipes", () => {
    expect(replace("- $review\n\ttext")).toBe(`- ${link("review")}\n\ttext`);
    expect(replace("> [$review](\n> /target\n> )")).toBe("> [$review](\n> /target\n> )");
    expect(replace("`literal\n\n$review\n\n`")).toBe(`\`literal\n\n${link("review")}\n\n\``);

    const escapedCell = "| $a\\|b |\n| --- |";
    expect(replace(escapedCell)).toBe(escapedCell);
    const table =
      "| a\\|b | $review |\n| --- | --- |\n| `a\\|$review` | $review |\n| $review | last |";
    expect(replace(table)).toBe(
      `| a\\|b | ${link("review")} |\n| --- | --- |\n| \`a\\|$review\` | ${link("review")} |\n| ${link("review")} | last |`,
    );
  });

  it("supports qualified references and literal excludeBefore characters", () => {
    const options = {
      sigil: "#",
      name: "[1-9][0-9]*",
      qualifier: "[a-z]+/[a-z]+",
      excludeBefore: "&^]\\-",
      resolve: (name: string, qualified?: string) =>
        qualified === "skip/repo" ? undefined : `<${qualified ?? ""}#${name}>`,
    };
    expect(
      replaceProseReferences(
        "see #1 acme/app#2 skip/repo#3 &#4 a^#5 b]#6 x-acme/app#7 `acme/app#8`",
        options,
      ),
    ).toBe("see <#1> <acme/app#2> skip/repo#3 &#4 a^#5 b]#6 x-acme/app#7 `acme/app#8`");
  });

  it("detects cursor prefixes in prose while returning null in literal or excluded contexts", () => {
    expect(prefixAt("😀 $", 4)).toBe("$");
    expect(prefixAt("first\r\n> **$re**", 14)).toBe("$re");
    expect(prefixAt("`$re`", 4)).toBeNull();
    expect(prefixAt("[$re](/target)", 4)).toBeNull();
    expect(prefixAt(String.raw`\$$re`, 5)).toBeNull();
    expect(
      findProseReferencePrefix("&#1", 3, { sigil: "#", partialName: "[0-9]*", excludeBefore: "&" }),
    ).toBeNull();
  });

  it("stacks autocomplete: owns prose prefixes, inserts spacing, and delegates outside prose or stale prefixes", async () => {
    const signal = new AbortController().signal;
    const item = { value: "$alpha", label: "$alpha" };
    let delegated = 0;
    const fallbackResult = { lines: ["fallback"], cursorLine: 0, cursorCol: 8 };
    const current: AutocompleteProvider = {
      triggerCharacters: ["!"],
      async getSuggestions() {
        delegated += 1;
        return { prefix: "$p", items: [{ value: "$path", label: "$path" }] };
      },
      applyCompletion: () => fallbackResult,
    };
    const provider = stackProseReferenceAutocomplete(current, {
      sigil: "$",
      partialName: "[a-z]*",
      suggest: (query) => (item.value.slice(1).startsWith(query) ? [item] : []),
    });

    expect(provider.triggerCharacters).toEqual(["!", "$"]);
    expect(await provider.getSuggestions(["use $al"], 0, 7, { signal })).toEqual({
      prefix: "$al",
      items: [item],
    });
    expect(await provider.getSuggestions(["$zzz"], 0, 4, { signal })).toBeNull();
    expect(delegated).toBe(0);

    expect(provider.applyCompletion(["first", "see $al, more"], 1, 7, item, "$al")).toEqual({
      lines: ["first", "see $alpha , more"],
      cursorLine: 1,
      cursorCol: 11,
    });
    expect(provider.applyCompletion(["$al"], 0, 3, item, "$a")).toBe(fallbackResult);

    expect(await provider.getSuggestions(["`$p`"], 0, 3, { signal })).toEqual({
      prefix: "$p",
      items: [{ value: "$path", label: "$path" }],
    });
    expect(delegated).toBe(1);
  });

  it("passes AbortSignal to async suggest and drops suggestions after abort", async () => {
    const controller = new AbortController();
    let received: AbortSignal | undefined;
    const provider = stackProseReferenceAutocomplete(
      {
        getSuggestions: async () => null,
        applyCompletion: (lines, cursorLine, cursorCol) => ({ lines, cursorLine, cursorCol }),
      },
      {
        sigil: "#",
        partialName: "[0-9]*",
        suggest: async (_query, signal) => {
          received = signal;
          controller.abort();
          return [{ value: "#1", label: "#1" }];
        },
      },
    );
    expect(
      await provider.getSuggestions(["see #"], 0, 5, { signal: controller.signal }),
    ).toBeNull();
    expect(received).toBe(controller.signal);
  });
});
