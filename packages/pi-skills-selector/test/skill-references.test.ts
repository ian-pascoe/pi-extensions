import { describe, expect, test } from "vite-plus/test";
import { transformSkillReferences, type Skill } from "../src/skill-references.js";

describe("Skill References", () => {
  test("escapes odd catalogue names and prefers the longest overlapping match", () => {
    const catalogue: Skill[] = [
      { name: "review", path: "/skills/review/SKILL.md" },
      { name: "review.deep", path: "/skills/deep/SKILL.md" },
      { name: "c++", path: "/skills/cpp/SKILL.md" },
      { name: "a|b", path: "/skills/pipe/SKILL.md" },
    ];
    expect(transformSkillReferences("$review.deep, $c++, and $review.extra.", catalogue)).toBe(
      "[$review.deep](/skills/deep/SKILL.md), [$c++](/skills/cpp/SKILL.md), and $review.extra.",
    );
    expect(transformSkillReferences("| $a\\|b |\n| --- |", catalogue)).toBe("| $a\\|b |\n| --- |");
  });

  test("encodes special and non-ASCII characters in absolute link destinations", () => {
    expect(
      transformSkillReferences("$review", [
        { name: "review", path: "/tmp/a b(1)#draft?%/語/SKILL.md" },
      ]),
    ).toBe("[$review](/tmp/a%20b%281%29%23draft%3F%25/%E8%AA%9E/SKILL.md)");
  });

  test("leaves relative, ill-formed, and unknown references literal", () => {
    expect(
      transformSkillReferences("$rel $bad $unknown", [
        { name: "rel", path: "relative/SKILL.md" },
        { name: "bad", path: "/tmp/\ud800/SKILL.md" },
      ]),
    ).toBe("$rel $bad $unknown");
  });
});
