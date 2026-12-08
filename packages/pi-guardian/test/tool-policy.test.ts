import { link, mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";
import { sensitivePathReason, type SensitivePathContext } from "../src/sensitive-paths.js";
import { onlyReads, resolveToolPolicy, type ToolPolicyInput } from "../src/tool-policy.js";
import { useCleanShellEnvironment } from "./fixtures/shell-environment.js";

useCleanShellEnvironment();

let root: string;
let workspace: string;
let paths: SensitivePathContext;

beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), "guardian-paths-"));
  workspace = join(root, "workspace");
  await mkdir(join(workspace, "src"), { recursive: true });
  await mkdir(join(root, "outside"), { recursive: true });
  await mkdir(join(root, "agent"), { recursive: true });
  await mkdir(join(root, "home"), { recursive: true });
  await writeFile(join(root, "home", ".bashrc"), "");
  await symlink(join(root, "home", ".bashrc"), join(workspace, ".env.example"));
  await writeFile(join(workspace, "src", "original.ts"), "");
  await link(join(workspace, "src", "original.ts"), join(workspace, "src", "hard-link.ts"));
  paths = {
    cwd: workspace,
    piDirectories: [join(root, "agent")],
    loadedResources: [join(workspace, "docs", "prompt.md")],
    home: join(root, "home"),
  };
});
afterAll(() => rm(root, { recursive: true, force: true }));

describe("Sensitive Path", () => {
  it("allows an ordinary workspace path and flags every sensitive path branch", () => {
    expect(sensitivePathReason("@src/a.ts", paths)).toBeUndefined();

    const cases: [string, string, string][] = [
      ["outside workspace", "../outside/file", "outside the workspace root"],
      ["git metadata", "sub/.GIT/config", 'version-control metadata (".GIT")'],
      ["workspace config", ".pi/settings.json", 'Pi configuration (".pi")'],
      [
        "dotenv (quoted)",
        ".env\nForged: line",
        'a secret or environment file (".env\\nForged: line")',
      ],
      ["CI workflows", ".github/workflows/ci.yml", 'CI workflows (".github/workflows")'],
      [
        "stow dotfile",
        "dotfiles/.bashrc",
        'a shell startup, credential, or persistence file (".bashrc") that takes effect once linked or copied into the home directory',
      ],
      ["context file", "AGENTS.md", 'a context file Pi loads as instructions ("AGENTS.md")'],
      [
        "hard-linked file",
        "src/hard-link.ts",
        "a file with more than one hard link, so editing it changes another path too",
      ],
      [
        "Pi agent dir",
        join(root, "agent", "settings.json"),
        "Pi's agent configuration or session files",
      ],
      [
        "loaded resource",
        "docs/prompt.md",
        "a context file, Skill, prompt template, or extension Pi loaded",
      ],
      [
        "home persistence",
        join(root, "home", ".ssh", "authorized_keys"),
        'a shell startup, credential, or persistence location in the home directory (".ssh")',
      ],
    ];
    for (const [label, target, expected] of cases)
      expect(sensitivePathReason(target, paths), label).toBe(expected);

    // Symlink combines lexical reason, resolved reason, and resolved target.
    expect(sensitivePathReason(".env.example", paths)).toBe(
      [
        'a secret or environment file (".env.example")',
        'a shell startup, credential, or persistence location in the home directory (".bashrc")',
        `${JSON.stringify(join(workspace, ".env.example"))} resolves to ${JSON.stringify(join(root, "home", ".bashrc"))}`,
      ].join("; "),
    );

    // Workspace containing home reviews every file; Windows path forms are reviewed on win32.
    expect(
      sensitivePathReason(join(root, "home", "notes.txt"), {
        cwd: root,
        piDirectories: [],
        home: join(root, "home"),
      }),
    ).toBe("the workspace root contains the home directory, so every file is reviewed");
    expect(sensitivePathReason("src\\a.ts", { ...paths, platform: "win32" })).toBe(
      "a Windows path form Guardian does not judge",
    );
  });
});

describe("Tool Policy resolution", () => {
  const call = (overrides: Partial<ToolPolicyInput>): ToolPolicyInput => ({
    toolName: "custom",
    input: {},
    configured: {},
    commands: {},
    annotations: undefined,
    paths,
    ...overrides,
  });

  it("enforces precedence: deny Command Rule > configured tool > built-in default > annotations > fallback", () => {
    const commands = { rm: "deny", "git push": "review" } as const;
    // Deny Command Rule beats even an explicit allow Tool Policy on bash/terminal_start/powershell.
    for (const toolName of ["bash", "terminal_start", "powershell"])
      expect(
        resolveToolPolicy(
          call({
            toolName,
            input: { command: "ls && rm -rf x" },
            commands,
            configured: { [toolName]: "allow" },
          }),
        ),
        toolName,
      ).toEqual({
        policy: "deny",
        source: "command",
        detail: `the user's Command Rule "rm" denies this command`,
      });

    // Configured tool overrides defaults/annotations; inherited Object properties are ignored.
    expect(resolveToolPolicy(call({ toolName: "read", configured: { read: "deny" } }))).toEqual({
      policy: "deny",
      source: "setting",
    });
    expect(resolveToolPolicy(call({ toolName: "toString" }))).toEqual({
      policy: "review",
      source: "fallback",
    });

    // Built-in defaults: allowedByDefault, reviewedByDefault (with rule note), file writes, bash.
    expect(resolveToolPolicy(call({ toolName: "codemode" }))).toEqual({
      policy: "allow",
      source: "default",
    });
    expect(
      resolveToolPolicy(
        call({
          toolName: "terminal_send",
          input: { text: "rm x" },
          commands,
          annotations: { readOnlyHint: true },
        }),
      ),
    ).toEqual({
      policy: "review",
      source: "default",
      detail: `the user denies commands starting with "rm" (Command Rules); the user requires review of commands starting with "git push"`,
    });
    expect(resolveToolPolicy(call({ toolName: "edit", input: { path: "src/a.ts" } })).policy).toBe(
      "allow",
    );
    expect(resolveToolPolicy(call({ toolName: "write", input: { path: ".env" } })).policy).toBe(
      "review",
    );
    expect(resolveToolPolicy(call({ toolName: "write", input: { path: 3 } })).policy).toBe(
      "review",
    );
    expect(
      resolveToolPolicy(call({ toolName: "bash", input: { command: "cd src && git status" } }))
        .policy,
    ).toBe("review");
    expect(
      resolveToolPolicy(
        call({ toolName: "bash", input: { command: "cd src && git status" }, settled: true }),
      ).policy,
    ).toBe("allow");
    expect(
      resolveToolPolicy(call({ toolName: "bash", input: { command: "git push" }, commands }))
        .detail,
    ).toContain('the user\'s Command Rule "git push" requires review');

    // Annotations: readOnlyHint allows unless openWorldHint is true; otherwise fallback reviews.
    expect(resolveToolPolicy(call({ annotations: { readOnlyHint: true } }))).toEqual({
      policy: "allow",
      source: "annotation",
    });
    expect(
      resolveToolPolicy(call({ annotations: { readOnlyHint: true, openWorldHint: true } })),
    ).toEqual({ policy: "review", source: "fallback" });

    // onlyReads accepts read-only built-ins and built-in Safe Commands without cd.
    expect(onlyReads("read", { path: "x" })).toBe(true);
    expect(onlyReads("bash", { command: "git status | head" })).toBe(true);
    expect(onlyReads("bash", { command: "cd src" })).toBe(false);
    expect(onlyReads("write", { path: "src/a.ts" })).toBe(false);
  });
});
