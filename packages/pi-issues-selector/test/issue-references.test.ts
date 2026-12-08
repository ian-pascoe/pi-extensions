import { describe, expect, test } from "vite-plus/test";
import { GITHUB } from "../src/github-host.js";
import { GITLAB } from "../src/gitlab-host.js";
import type { IssueRepositoryLookup } from "../src/issue-repository.js";
import { transformIssueReferences } from "../src/issue-references.js";

const githubLookup: IssueRepositoryLookup = {
  kind: "found",
  repository: { host: "octo.ghe.com", owner: "acme", repo: "widgets" },
  adapter: GITHUB,
  host: "octo.ghe.com",
};

const gitlabLookup: IssueRepositoryLookup = {
  kind: "found",
  repository: { host: "gitlab.com", owner: "group/sub", repo: "project" },
  adapter: GITLAB,
  host: "gitlab.com",
};

describe("transformIssueReferences", () => {
  test("converts GitHub bare and owner/repo references on repo host and guards boundaries", () => {
    expect(
      transformIssueReferences("See #123 and acme/other#5, not !3 or a/b/c#4.", githubLookup),
    ).toBe(
      "See [#123](https://octo.ghe.com/acme/widgets/issues/123) and [acme/other#5](https://octo.ghe.com/acme/other/issues/5), not !3 or a/b/c#4.",
    );
    for (const literal of [
      "\\#123",
      "[#123](https://example.com)",
      "&#123;",
      "#1st",
      "#123.5",
      "issue#123",
      "#0",
      "#12345678901",
      "`#123`",
      "https://example.com/page#123",
      "x/y/z#1",
      ".acme/other#1",
      ":acme/other#1",
      "@acme/other#1",
      "acme/other#1/",
      "-acme/other#1",
    ]) {
      expect(transformIssueReferences(literal, githubLookup)).toBe(literal);
    }
  });

  test("converts GitLab # issues and ! merge requests up to 21 segments and is idempotent", () => {
    const deep21 = Array.from({ length: 21 }, (_, index) => `g${index}`).join("/");
    const once = transformIssueReferences(
      `Fix #12, ${deep21}#1, ${deep21}/x#1, a/b!7, and !3`,
      gitlabLookup,
    );
    expect(once).toBe(
      `Fix [#12](https://gitlab.com/group/sub/project/-/issues/12), [${deep21}#1](https://gitlab.com/${deep21}/-/issues/1), ${deep21}/x#1, [a/b!7](https://gitlab.com/a/b/-/merge_requests/7), and [!3](https://gitlab.com/group/sub/project/-/merge_requests/3)`,
    );
    expect(transformIssueReferences(once, gitlabLookup)).toBe(once);
  });

  test("leaves GitLab non-reference boundaries and code spans literal", () => {
    for (const literal of [
      "see ./foo/bar#12",
      "group/proj.git#3",
      "https://gitlab.com/group/proj#1",
      "proj#12",
      "x!=3",
      "!0",
      "Hello!3",
      "`!3`",
      "!!3",
    ]) {
      expect(transformIssueReferences(literal, gitlabLookup)).toBe(literal);
    }
  });

  test("stays literal when unresolved and defaults qualified 2-segment refs to github.com when none", () => {
    expect(transformIssueReferences("#1 !2 a/b#3", { kind: "unresolved" })).toBe("#1 !2 a/b#3");
    expect(transformIssueReferences("#1 !2 a/b#3 a/b/c#4", { kind: "none" })).toBe(
      "#1 !2 [a/b#3](https://github.com/a/b/issues/3) a/b/c#4",
    );
  });
});
