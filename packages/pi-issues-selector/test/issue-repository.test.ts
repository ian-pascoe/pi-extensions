import { execFile, spawnSync } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, test } from "vite-plus/test";
import { GITHUB, parseOwnerRepo } from "../src/github-host.js";
import { GITLAB } from "../src/gitlab-host.js";
import type { ConfiguredHosts, IssueHost } from "../src/issue-host.js";
import {
  lookupIssueRepository,
  parseRemoteUrl,
  resolveIssueRepository,
  selectIssueRepository,
  type RunCommand,
} from "../src/issue-repository.js";

const configuredFor = (adapter: IssueHost, ...hosts: string[]): ConfiguredHosts =>
  new Map([[adapter, new Map(hosts.map((host) => [host, host]))]]);
const cfg = (...lines: string[]): string => `${lines.join("\n")}\n`;
const pathOf = (...lines: string[]): string | undefined =>
  selectIssueRepository(cfg(...lines))?.path;

describe("remote parsing and selection", () => {
  test("parses HTTPS, SCP, and SSH remote URLs and owner/repo names, rejecting invalid forms", () => {
    expect(parseRemoteUrl("https://user:token@GitHub.com/acme/widgets.git")).toEqual({
      host: "github.com",
      path: "acme/widgets",
    });
    expect(parseRemoteUrl("git@github.com:acme/widgets.git")).toEqual({
      host: "github.com",
      path: "acme/widgets",
    });
    expect(parseRemoteUrl("ssh://git@gitlab.example:2222/group/project.git/")).toEqual({
      host: "gitlab.example",
      path: "group/project",
    });
    for (const bad of [
      "/srv/git/w.git",
      "file:///srv/w.git",
      "https://github.com/",
      "https://bad_host/a/b",
    ]) {
      expect(parseRemoteUrl(bad)).toBeUndefined();
    }
    expect(parseOwnerRepo("acme/my.repo_1")).toEqual({ owner: "acme", repo: "my.repo_1" });
    for (const bad of ["acme", "a/b/c", "-a/b", "a--b/c", "a/..", "a/", "/a", "a/b c"]) {
      expect(parseOwnerRepo(bad)).toBeUndefined();
    }
  });

  test("applies remote precedence and gh-resolved / glab-resolved-base markers", () => {
    const remotes = [
      "remote.fork.url git@github.com:me/fork.git",
      "remote.gitlab.url git@gitlab.com:me/gitlab.git",
      "remote.origin.url git@github.com:me/origin.git",
      "remote.github.url git@github.com:me/github.git",
      "remote.upstream.url git@github.com:acme/widgets.git",
    ];
    expect(pathOf(...remotes)).toBe("acme/widgets");
    expect(pathOf(...remotes.slice(0, 4))).toBe("me/github");
    expect(pathOf(...remotes.slice(0, 3))).toBe("me/origin");
    expect(pathOf(...remotes.slice(0, 2))).toBe("me/gitlab");
    expect(
      pathOf(
        "remote.upstream.url https://github.com/acme/widgets/extra",
        "remote.origin.url git@github.com:me/origin.git",
      ),
    ).toBe("me/origin");

    // gh-resolved overrides remote precedence and beats glab-resolved-base.
    expect(
      selectIssueRepository(
        cfg(
          "remote.upstream.url git@github.com:acme/widgets.git",
          "remote.origin.url git@octo.ghe.com:me/widgets.git",
          "remote.origin.gh-resolved acme/core",
        ),
      ),
    ).toEqual({ host: "octo.ghe.com", path: "acme/core" });
    expect(
      pathOf(
        "remote.origin.url git@gitlab.com:me/glab.git",
        "remote.origin.glab-resolved-base base",
        "remote.mirror.url git@github.com:me/gh.git",
        "remote.mirror.gh-resolved base",
      ),
    ).toBe("me/gh");

    // glab-resolved-base reads base:<path> and falls back to legacy glab-resolved only when absent.
    const gl = [
      "remote.upstream.url git@gitlab.com:g/up.git",
      "remote.origin.url git@gitlab.com:me/fork.git",
    ];
    expect(pathOf(...gl, "remote.origin.glab-resolved-base base:group/sub/project")).toBe(
      "group/sub/project",
    );
    expect(pathOf(...gl, "remote.origin.glab-resolved base:legacy/path")).toBe("legacy/path");
    expect(
      pathOf(...gl, "remote.origin.glab-resolved base", "remote.origin.glab-resolved-base head"),
    ).toBe("g/up");
  });
});

describe("lookupIssueRepository", () => {
  const never = async (): Promise<ConfiguredHosts> => {
    throw new Error("configured hosts must not be read for built-in hosts");
  };

  test("resolves built-in hosts without reading config and rejects spoofed or dual-configured hosts", async () => {
    expect(
      await lookupIssueRepository(
        "remote.origin.url ssh://git@ssh.github.com:443/acme/widgets.git\n",
        never,
      ),
    ).toEqual({
      kind: "found",
      adapter: GITHUB,
      host: "github.com",
      repository: { host: "ssh.github.com", owner: "acme", repo: "widgets" },
    });
    expect(
      await lookupIssueRepository(
        "remote.origin.url https://gitlab.com/group/sub/widgets.git\n",
        never,
      ),
    ).toMatchObject({
      kind: "found",
      adapter: GITLAB,
      host: "gitlab.com",
      repository: { owner: "group/sub", repo: "widgets" },
    });

    const configured = async () => configuredFor(GITHUB, "github.corp.example");
    for (const host of ["github.com.evil.example", "ghe.com", "xghe.com"]) {
      expect(
        await lookupIssueRepository(
          `remote.origin.url https://${host}/acme/widgets.git\n`,
          configured,
        ),
      ).toEqual({
        kind: "unresolved",
      });
    }
    const both = async () =>
      new Map([
        ...configuredFor(GITHUB, "shared.example"),
        ...configuredFor(GITLAB, "shared.example"),
      ]);
    expect(
      await lookupIssueRepository("remote.origin.url https://shared.example/a/b.git\n", both),
    ).toEqual({
      kind: "unresolved",
    });
  });

  test("maps GitLab ssh_host to web host and never falls back past an unresolved selected remote", async () => {
    const configured = async () =>
      new Map([
        [
          GITLAB,
          new Map([
            ["gitlab.corp.example", "gitlab.corp.example"],
            ["ssh.corp.example", "gitlab.corp.example"],
          ]),
        ],
      ]);
    expect(
      await lookupIssueRepository(
        "remote.origin.url git@ssh.corp.example:group/project.git\n",
        configured,
      ),
    ).toEqual({
      kind: "found",
      adapter: GITLAB,
      host: "gitlab.corp.example",
      repository: { host: "ssh.corp.example", owner: "group", repo: "project" },
    });

    const ghCorp = async () => configuredFor(GITHUB, "github.corp.example");
    expect(
      await lookupIssueRepository(
        "remote.upstream.url https://github.corp.example/a/b/c.git\nremote.origin.url https://github.com/me/origin.git\n",
        ghCorp,
      ),
    ).toEqual({ kind: "unresolved" });
  });
});

describe("resolveIssueRepository (real git)", () => {
  const dirs: string[] = [];
  const run = promisify(execFile);
  const hosts = {
    environment: { env: {}, platform: "linux", homedir: "/home/me" },
    readText: async () => undefined,
  };
  const gitRunner: RunCommand = async (command, args, options) => {
    const r = spawnSync(command, args, { cwd: options?.cwd, encoding: "utf8" });
    return {
      stdout: r.stdout,
      stderr: r.stderr,
      code: r.status ?? 1,
      killed: false,
      truncated: false,
    };
  };
  afterEach(async () => {
    await Promise.all(dirs.splice(0).map((d) => rm(d, { recursive: true, force: true })));
  });

  test("reads real git config remotes and gh-resolved, returning none outside git and unresolved for local remotes", async () => {
    const outside = await mkdtemp(join(tmpdir(), "pi-issues-outside-"));
    const repo = await mkdtemp(join(tmpdir(), "pi-issues-repo-"));
    dirs.push(outside, repo);

    expect(await resolveIssueRepository(gitRunner, outside, hosts)).toEqual({ kind: "none" });
    await run("git", ["init", "-q"], { cwd: repo });
    expect(await resolveIssueRepository(gitRunner, repo, hosts)).toEqual({ kind: "none" });
    await run("git", ["remote", "add", "origin", "/srv/git/widgets.git"], { cwd: repo });
    expect(await resolveIssueRepository(gitRunner, repo, hosts)).toEqual({ kind: "unresolved" });
    await run("git", ["remote", "set-url", "origin", "git@github.com:me/widgets.git"], {
      cwd: repo,
    });
    await run("git", ["remote", "add", "upstream", "https://github.com/acme/widgets.git"], {
      cwd: repo,
    });
    expect(await resolveIssueRepository(gitRunner, repo, hosts)).toMatchObject({
      kind: "found",
      repository: { owner: "acme", repo: "widgets" },
    });
    await run("git", ["config", "remote.origin.gh-resolved", "base"], { cwd: repo });
    expect(await resolveIssueRepository(gitRunner, repo, hosts)).toMatchObject({
      kind: "found",
      repository: { owner: "me", repo: "widgets" },
    });
  });
});
