import { describe, expect, test } from "vite-plus/test";
import { GITLAB } from "../src/gitlab-host.js";
import type { HostEnvironment } from "../src/issue-host.js";
import type { RunCommand } from "../src/issue-repository.js";

const repo = { host: "gitlab.com", owner: "group/sub", repo: "project" };
const signal = new AbortController().signal;
const reply =
  (stdout: string, code = 0, stderr = ""): RunCommand =>
  async () => ({ stdout, stderr, code, killed: false, truncated: false });

describe("GitLab host", () => {
  test("parses nested repository paths up to 21 segments and rejects unsafe segments", () => {
    const deep21 = Array.from({ length: 21 }, (_, i) => `g${i}`).join("/");
    expect(GITLAB.parseRepository("group/sub/project")).toEqual({
      owner: "group/sub",
      repo: "project",
    });
    expect(GITLAB.parseRepository(deep21)).toEqual({
      owner: Array.from({ length: 20 }, (_, i) => `g${i}`).join("/"),
      repo: "g20",
    });
    for (const bad of [
      "project",
      `${deep21}/g21`,
      "group//project",
      "group/../project",
      "group/project.git",
      "group/sub.atom/project",
      "group/pro%20ject",
    ]) {
      expect(GITLAB.parseRepository(bad)).toBeUndefined();
    }
  });

  test("parses issue and merge request states and distinguishes needs-cli from unavailable", async () => {
    const issues = [
      { id: 1, iid: 5, title: "Open", state: "opened" },
      { id: 2, iid: 4, title: "Closed", state: "closed" },
      { id: 3, iid: 3, title: "Bad", state: "merged" },
    ];
    expect(await GITLAB.listRecent(repo, "#", reply(JSON.stringify(issues)), signal)).toEqual({
      ok: true,
      issues: [
        { number: 5, title: "Open", kind: "issue", state: "open" },
        { number: 4, title: "Closed", kind: "issue", state: "closed" },
      ],
    });
    const mrs = [
      { id: 1, iid: 6, title: "Open", state: "opened", draft: false },
      { id: 2, iid: 5, title: "Draft", state: "opened", draft: true },
      { id: 3, iid: 4, title: "Merged", state: "merged", draft: true },
      { id: 4, iid: 3, title: "Locked", state: "locked", draft: null },
    ];
    expect(await GITLAB.listRecent(repo, "!", reply(JSON.stringify(mrs)), signal)).toEqual({
      ok: true,
      issues: [
        { number: 6, title: "Open", kind: "merge request", state: "open" },
        { number: 5, title: "Draft", kind: "merge request", state: "draft" },
        { number: 4, title: "Merged", kind: "merge request", state: "merged" },
        { number: 3, title: "Locked", kind: "merge request", state: "open" },
      ],
    });
    for (const run of [
      reply("", 1, ""),
      reply("", 1, "glab: 401 Unauthorized"),
      reply("", 1, "glab: 404 Project Not Found"),
    ]) {
      expect(await GITLAB.listRecent(repo, "#", run, signal)).toEqual({
        ok: false,
        reason: "needs-cli",
      });
    }
    for (const run of [
      reply("", 1, "glab: 429 Too Many Requests"),
      reply("", 1, "request: glab: 404 later"),
    ]) {
      expect(await GITLAB.listRecent(repo, "#", run, signal)).toEqual({
        ok: false,
        reason: "unavailable",
      });
    }
  });

  test("resolves config path precedence, maps ssh_host without overriding host keys, and ignores malformed YAML", async () => {
    const readPaths = async (env: Record<string, string | undefined>, platform: string) => {
      const paths: string[] = [];
      await GITLAB.configuredHosts({
        environment: {
          env,
          platform,
          homedir: platform === "win32" ? "C:\\Users\\me" : "/home/me",
        },
        readText: async (path) => {
          paths.push(path);
          return undefined;
        },
      });
      return paths;
    };
    expect(await readPaths({ GLAB_CONFIG_DIR: "/cfg", XDG_CONFIG_HOME: "/xdg" }, "linux")).toEqual([
      "/cfg/config.yml",
    ]);
    expect(await readPaths({}, "darwin")).toEqual([
      "/home/me/.config/glab-cli/config.yml",
      "/home/me/Library/Application Support/glab-cli/config.yml",
    ]);

    const file = "/home/me/.config/glab-cli/config.yml";
    const env: HostEnvironment = {
      env: { GITLAB_HOST: "env.example" },
      platform: "linux",
      homedir: "/home/me",
    };
    const yaml =
      "host: default.example\nhosts:\n  GitLab.Example:\n    ssh_host: SSH.Gitlab.Example\n  a.example:\n    ssh_host: b.example\n  b.example:\n    ssh_host: 5\n";
    const mapped = await GITLAB.configuredHosts({
      environment: env,
      readText: async (path) => (path === file ? yaml : undefined),
    });
    expect([...mapped].sort(([a], [b]) => a.localeCompare(b))).toEqual([
      ["a.example", "a.example"],
      ["b.example", "b.example"],
      ["gitlab.example", "gitlab.example"],
      ["ssh.gitlab.example", "gitlab.example"],
    ]);
    expect(
      await GITLAB.configuredHosts({
        environment: env,
        readText: async () => "hosts: [unclosed\n",
      }),
    ).toEqual(new Map());
  });
});
