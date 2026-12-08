import { describe, expect, test } from "vite-plus/test";
import { GITHUB } from "../src/github-host.js";
import type { HostEnvironment } from "../src/issue-host.js";
import type { RunCommand } from "../src/issue-repository.js";

const repo = { host: "github.com", owner: "acme", repo: "widgets" };
const signal = new AbortController().signal;
const reply =
  (stdout: string, code = 0, stderr = "", killed = false): RunCommand =>
  async () => ({ stdout, stderr, code, killed, truncated: false });

describe("GitHub host", () => {
  test("parses issue and PR states and skips malformed entries", async () => {
    const items = [
      { number: 5, title: "Open", state: "open" },
      { number: 4, title: "Closed", state: "closed" },
      { number: 3, title: "PR", state: "open", pull_request: { merged_at: null } },
      { number: 2, title: "Draft", state: "open", draft: true, pull_request: {} },
      { number: 1, title: "Merged", state: "closed", pull_request: { merged_at: "2026-01-01" } },
      { number: 0, title: "Closed PR", state: "closed", pull_request: { merged_at: null } },
      null,
      { number: "7", title: "bad", state: "open" },
      { number: 7, title: "bad state", state: "locked" },
    ];
    expect(await GITHUB.listRecent(repo, "#", reply(JSON.stringify(items)), signal)).toEqual({
      ok: true,
      issues: [
        { number: 5, title: "Open", kind: "issue", state: "open" },
        { number: 4, title: "Closed", kind: "issue", state: "closed" },
        { number: 3, title: "PR", kind: "pull request", state: "open" },
        { number: 2, title: "Draft", kind: "pull request", state: "draft" },
        { number: 1, title: "Merged", kind: "pull request", state: "merged" },
        { number: 0, title: "Closed PR", kind: "pull request", state: "closed" },
      ],
    });
  });

  test("distinguishes needs-cli from unavailable failures", async () => {
    expect(await GITHUB.listRecent(repo, "#", reply("", 4, "gh auth login"), signal)).toEqual({
      ok: false,
      reason: "needs-cli",
    });
    expect(await GITHUB.listRecent(repo, "#", reply("", 1, ""), signal)).toEqual({
      ok: false,
      reason: "needs-cli",
    });
    for (const run of [reply("", 1, "HTTP 404"), reply("", 1, "", true), reply("not json")]) {
      expect(await GITHUB.listRecent(repo, "#", run, signal)).toEqual({
        ok: false,
        reason: "unavailable",
      });
    }
  });

  test("reads hosts.yml (with env precedence) and GH_HOST lower-cased, ignoring unreadable YAML", async () => {
    const readPaths = async (env: Record<string, string | undefined>, platform: string) => {
      const paths: string[] = [];
      const hosts = await GITHUB.configuredHosts({
        environment: {
          env,
          platform,
          homedir: platform === "win32" ? "C:\\Users\\me" : "/home/me",
        },
        readText: async (path) => {
          paths.push(path);
          return "GitHub.Corp.Example:\n  users:\n    me:\n";
        },
      });
      return { paths, hosts: [...hosts.keys()].sort() };
    };
    expect(
      await readPaths(
        { GH_CONFIG_DIR: "/cfg", XDG_CONFIG_HOME: "/xdg", GH_HOST: "B.Example" },
        "linux",
      ),
    ).toEqual({ paths: ["/cfg/hosts.yml"], hosts: ["b.example", "github.corp.example"] });
    expect((await readPaths({ APPDATA: "C:\\App" }, "win32")).paths).toEqual([
      "C:\\App\\GitHub CLI\\hosts.yml",
    ]);

    const env: HostEnvironment = { env: {}, platform: "darwin", homedir: "/home/me" };
    expect(
      await GITHUB.configuredHosts({ environment: env, readText: async () => "a: [unclosed\n" }),
    ).toEqual(new Map());
  });
});
