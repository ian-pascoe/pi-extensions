import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";
import {
  isSafeCommand,
  judgeCommand,
  literalWords,
  type ShellEnvironment,
} from "../src/safe-command.js";
import type { SensitivePathContext } from "../src/sensitive-paths.js";
import { onlyReads } from "../src/tool-policy.js";
import { useCleanShellEnvironment } from "./fixtures/shell-environment.js";

useCleanShellEnvironment();

describe("Safe Command", () => {
  it("allows built-in safe commands, safe operators, safe quotes, stderr redirects, and sed -n print", () => {
    for (const command of [
      "ls -la src | head -5 && git status || pwd; git branch -a",
      "find . -name package.json -type f",
      "rg -n 'tool_call' packages",
      `grep -E 'a|b' "c d" && echo "a; b" 'x|y' "$(echo)"`.replace('"$(echo)"', "'$(echo)'"),
      "echo a'|'b\"&\"c && git diff HEAD~1",
      "2>/dev/null ls 2>&1 | sed -n '/start/,/end/p'",
    ])
      expect(isSafeCommand(command), command).toBe(true);
  });

  it.each([
    ["control char / newline", "ls\npwd"],
    ["unsafe operator (|&)", "ls |& head"],
    ["background job", "ls & pwd"],
    ["subshell", "(ls)"],
    ["unquoted shell syntax (redirect)", "echo hi > out"],
    ["double-quote expansion", 'echo "$HOME"'],
    ["ANSI-C string", "echo $'a\\nb'"],
    ["unterminated quote", "echo 'a"],
    ["tilde expansion", "cat ~/.aws/credentials"],
    ["tilde after =", "grep --file=~/.netrc x"],
    ["empty command", "   "],
    ["env assignment prefix", "PAGER=evil git log"],
    ["program path", "./ls"],
    ["unknown program", "curl https://example.com"],
    ["find dangerous action", "find . -delete"],
    ["rg --pre", "rg --pre=sh x"],
    ["git global option", "git -c core.pager=evil log"],
    ["git disallowed subcommand", "git push"],
    ["git output option", "git diff --output=/tmp/x"],
    ["git branch mutation", "git branch -D main"],
    ["sed without -n", "sed 5p file"],
    ["sed write script", "sed -n '1p;w x' file"],
    ["sed trailing -i flag", "sed -n 5p -i file"],
    ["glued or non-stderr redirect", "ls 2>file"],
    ["redirect glued to word", "ls a2>/dev/null"],
  ])("reviews %s", (_branch, command) => {
    expect(isSafeCommand(command)).toBe(false);
  });

  it("applies allow, review, and deny Command Rules with longest-prefix precedence", () => {
    const rules = {
      git: "deny",
      "git status": "allow",
      "git log": "review",
      "npm test": "allow",
    } as const;
    expect(judgeCommand("git status && npm test -- --run", rules)).toEqual({ verdict: "allow" });
    expect(judgeCommand("git status && git log -1", rules)).toEqual({
      verdict: "review",
      rule: { prefix: "git log", policy: "review" },
    });
    expect(judgeCommand("git status && git diff", rules)).toMatchObject({
      verdict: "deny",
      rule: { prefix: "git", policy: "deny" },
    });
    // Redirects do not hide rule prefixes; literalWords rejects redirects and operators.
    expect(judgeCommand("2>&1 git log", rules).verdict).toBe("review");
    expect(literalWords("ls 2>/dev/null")).toBeUndefined();
    expect(literalWords(`grep -E 'a|b' "c d"`)).toEqual(["grep", "-E", "a|b", "c d"]);
  });

  it("denies across wrappers, case-folding platforms, and misreadable shell syntax", () => {
    const rules = { rm: "deny", "git push": "deny" } as const;
    for (const command of [
      "FOO=1 'rm' \"$HOME\"",
      "env -u HOME sudo -u root rm x",
      "if true; then rm x; fi",
      "echo hi # it's\nrm -rf build",
      "cat <<'EOF'\nDon't\nEOF\nrm -rf build",
      "$'\\x72m' -rf x",
      "r\\\nm -rf x",
      'echo "$(rm -rf x)"',
      "echo 'unterminated; rm -rf x",
    ])
      expect(judgeCommand(command, rules).verdict, JSON.stringify(command)).toBe("deny");

    // Quoted or non-command text is not denied.
    for (const command of ['echo "it\'s; rm x"', "rmdir x", "cat <<< 'rm x'"])
      expect(judgeCommand(command, rules).verdict, command).not.toBe("deny");

    // Program name case-folds on darwin/win32 only; arguments remain case-sensitive.
    const darwin = { cwd: "/nonexistent", piDirectories: [], platform: "darwin" } as const;
    const linux = { ...darwin, platform: "linux" } as const;
    expect(judgeCommand("RM -rf x", rules, darwin).verdict).toBe("deny");
    expect(judgeCommand("RM -rf x", rules, linux).verdict).toBe("review");
    expect(judgeCommand("git PUSH", rules, darwin).verdict).toBe("review");
  });

  describe("cd and shell environment", () => {
    let root: string;
    let workspace: string;
    let where: SensitivePathContext;

    beforeAll(async () => {
      root = await mkdtemp(join(tmpdir(), "guardian-cd-"));
      workspace = join(root, "workspace");
      for (const directory of [
        "workspace/.git",
        "workspace/src",
        "workspace/vendor/nested/.git",
        "workspace/bare/objects",
        "outside/inner",
        "home/.ssh",
        "home/notes",
        "home/docs",
        "agent",
      ])
        await mkdir(join(root, directory), { recursive: true });
      await writeFile(join(workspace, "bare", "HEAD"), "ref: refs/heads/main\n");
      await writeFile(join(workspace, "file.txt"), "");
      await symlink(join(root, "outside", "inner"), join(workspace, "inner-link"));
      await symlink(join(root, "home", "docs"), join(root, "outside", "link"));
      where = { cwd: workspace, piDirectories: [join(root, "agent")], home: join(root, "home") };
    });
    afterAll(() => rm(root, { recursive: true, force: true }));

    it("allows provably harmless cd inside workspace and reviews unsafe cd targets", () => {
      expect(isSafeCommand("cd src && git status", {}, where)).toBe(true);
      expect(isSafeCommand(`cd ${join(workspace, "src")} && git status`, {}, where)).toBe(true);
      expect(isSafeCommand("cd src && git status")).toBe(false);
      for (const command of [
        "cd .. && git status",
        "cd vendor/nested && git status",
        "cd bare && git log",
        "cd file.txt && git status",
        "cd - && git status",
        "cd src | git status",
        "cd inner-link/.. && git status",
      ])
        expect(isSafeCommand(command, {}, where), command).toBe(false);
    });

    it("handles unknown cd: allows non-directory-sensitive reads, reviews git, symlink-following, rules, and sensitive operands", () => {
      const home = join(root, "home");
      const outside = join(root, "outside");
      expect(isSafeCommand("cd /opt && ls", {}, where)).toBe(true);
      expect(isSafeCommand("git status && cd /opt && ls", {}, where)).toBe(true);
      expect(isSafeCommand("cd /opt && git status", {}, where)).toBe(false);
      expect(isSafeCommand("cd /opt && npm test", { "npm test": "allow" }, where)).toBe(false);
      expect(isSafeCommand("cd /opt && grep -R x .", {}, where)).toBe(false);
      expect(isSafeCommand("cd /opt && find -L . -name x", {}, where)).toBe(false);
      expect(isSafeCommand("cd /opt && rg -L x .", {}, where)).toBe(false);
      expect(isSafeCommand("cd /opt && grep --de x .", {}, where)).toBe(true);
      // Sensitive cd targets and relative operands reaching sensitive paths are reviewed.
      for (const command of [
        `cd ${home}/.ssh && ls`,
        `cd ${home} && ls`,
        `cd ${outside}/link/.. && ls`,
        `cd ${home}/notes && grep -rnf../.ssh/id_rsa x`,
        "cd .. && cat .git/config",
      ])
        expect(isSafeCommand(command, {}, where), command).toBe(false);
      // Rule-allowed directory change loses track of git but keeps user's explicit git rule.
      expect(isSafeCommand("pushd /opt && git status", { pushd: "allow" }, where)).toBe(false);
      expect(
        isSafeCommand("pushd /opt && git status", { pushd: "allow", git: "allow" }, where),
      ).toBe(true);
      expect(isSafeCommand("cd /opt && ls", {}, { ...where, cwd: root })).toBe(false);
    });

    it("enforces shell environment and shell-kind restrictions", () => {
      const clean = { env: { PATH: "/usr/bin:/bin" } };
      const safe = (command: string, env: ShellEnvironment) =>
        isSafeCommand(command, {}, where, env);

      expect(safe("cd src && git status", { env: { ...clean.env, GIT_DIR: "/x" } })).toBe(false);
      expect(safe("ls", { env: { ...clean.env, GIT_DIR: "/x" } })).toBe(true);
      expect(safe("cd src && ls", { env: { ...clean.env, GIT_EXEC_PATH: "rel" } })).toBe(false);
      expect(safe("cd src && ls", { env: { ...clean.env, BASH_ENV: "/x" } })).toBe(false);
      expect(safe("git status", { env: { ...clean.env, "BASH_FUNC_git%%": "() { :; }" } })).toBe(
        false,
      );
      expect(safe("rg -n x .", { env: { ...clean.env, RIPGREP_CONFIG_PATH: ".rgrc" } })).toBe(
        false,
      );
      expect(safe("ls", { env: { PATH: "bin:/usr/bin" } })).toBe(false);
      expect(safe("cd src", { env: { ...clean.env, CDPATH: "/elsewhere" } })).toBe(false);
      expect(safe("cd src && ls", { ...clean, commandPrefix: "shopt -s expand_aliases" })).toBe(
        false,
      );

      // Shell kinds: posix (zsh) allows plain built-ins, rejects quoted syntax & redirects;
      // other (pwsh) rejects built-in programs but honors literal allow rules.
      expect(safe("ls -la src", { ...clean, shellPath: "/bin/zsh" })).toBe(true);
      expect(safe(`grep -E "a|b" f`, { ...clean, shellPath: "/bin/zsh" })).toBe(false);
      expect(safe("ls 2>&1", { ...clean, shellPath: "/bin/zsh" })).toBe(false);
      expect(safe("cd src && ls", { ...clean, shellPath: "/bin/zsh" })).toBe(false);
      expect(safe("ls -la src", { ...clean, shellPath: "pwsh" })).toBe(false);
      expect(
        isSafeCommand("make check", { make: "allow" }, undefined, { env: {}, shellPath: "pwsh" }),
      ).toBe(true);
      expect(
        onlyReads("bash", { command: `grep -E "a|b" f` }, { env: {}, shellPath: "pwsh" }),
      ).toBe(false);
    });
  });
});
