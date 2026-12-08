import { execFile } from "node:child_process";
import {
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  readlink,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, test } from "vite-plus/test";
import {
  initializeGitCheckpointStore,
  type GitCheckpointUndoRecord,
} from "../src/git-checkpoint-store.js";

const execute = promisify(execFile);
const temporaryDirectories: string[] = [];
const ignoreUndoRecord = () => undefined;

async function temporaryDirectory(prefix: string): Promise<string> {
  const directory = await mkdtemp(resolve(tmpdir(), prefix));
  temporaryDirectories.push(directory);
  return directory;
}

async function git(cwd: string, ...arguments_: string[]): Promise<string> {
  return (await execute("git", arguments_, { cwd, encoding: "utf8" })).stdout.trim();
}

async function createRepository(): Promise<{ agentDirectory: string; repository: string }> {
  const repository = await temporaryDirectory("pi-git-checkpoints-repository-");
  const agentDirectory = await temporaryDirectory("pi-git-checkpoints-agent-");
  await git(repository, "init", "--quiet");
  await git(repository, "config", "user.email", "test@example.com");
  await git(repository, "config", "user.name", "Git Checkpoints Test");
  await writeFile(join(repository, "tracked.txt"), "one\n");
  await git(repository, "add", "tracked.txt");
  await git(repository, "commit", "--quiet", "-m", "initial");
  return { agentDirectory, repository };
}

afterEach(async () => {
  await Promise.all(
    temporaryDirectories
      .splice(0)
      .map((directory) => rm(directory, { force: true, recursive: true })),
  );
});

describe("Worktree Checkpoint store", () => {
  test("captures repo and standalone trees without mutating Git metadata, separating ignored and skipped paths", async () => {
    const { agentDirectory, repository } = await createRepository();
    const indexPath = resolve(
      repository,
      await git(repository, "rev-parse", "--git-path", "index"),
    );
    const beforeHead = await git(repository, "rev-parse", "HEAD");
    const store = await initializeGitCheckpointStore({
      agentDirectory,
      sessionId: "repo-session",
      startingDirectory: repository,
    });

    await writeFile(join(repository, ".gitignore"), "ignored.txt\n");
    await writeFile(join(repository, ".git", "info", "exclude"), "excluded.txt\n");
    await writeFile(join(repository, "ignored.txt"), "ignored\n");
    await writeFile(join(repository, "excluded.txt"), "excluded\n");
    await mkdir(join(repository, ".husky", "_"), { recursive: true });
    await writeFile(join(repository, ".husky", "_", ".gitignore"), "*\n");
    await writeFile(join(repository, ".husky", "_", "husky.sh"), "#!/bin/sh\n");
    await writeFile(join(repository, "large.bin"), Buffer.alloc(2 * 1024 * 1024 + 1, 1));
    await writeFile(join(repository, "binary.bin"), Buffer.from([0, 255, 1, 254]));
    await symlink("tracked.txt", join(repository, "linked.txt"));
    const nested = join(repository, "nested");
    await mkdir(nested);
    await git(nested, "init", "--quiet");
    await writeFile(join(nested, "nested.txt"), "nested\n");
    await git(repository, "update-index", "--add", "--cacheinfo", `160000,${beforeHead},submodule`);
    const beforeIndex = await readFile(indexPath);

    const first = await store.capture();
    expect(store.mode).toBe("repository");
    expect((await store.capture()).treeId).toBe(first.treeId);
    expect(first.skippedPaths).toEqual(["large.bin", "nested", "submodule"]);
    expect(first.ignoredPaths).toEqual([
      ".husky/_/.gitignore",
      ".husky/_/husky.sh",
      "excluded.txt",
      "ignored.txt",
    ]);
    expect(await readFile(indexPath)).toEqual(beforeIndex);
    expect(await git(repository, "rev-parse", "HEAD")).toBe(beforeHead);

    await writeFile(join(repository, "tracked.txt"), "two\n");
    await rm(join(repository, "binary.bin"));
    await writeFile(join(repository, "added.txt"), "added\n");
    expect(await store.compareTrees(first.treeId, (await store.capture()).treeId)).toEqual([
      { path: "added.txt", status: "A" },
      { path: "binary.bin", status: "D" },
      { path: "tracked.txt", status: "M" },
    ]);
    expect(await readlink(join(repository, "linked.txt"))).toBe("tracked.txt");

    const standalone = await temporaryDirectory("pi-git-checkpoints-standalone-");
    await writeFile(join(standalone, "plain.txt"), "plain\n");
    const standaloneStore = await initializeGitCheckpointStore({
      agentDirectory,
      sessionId: "standalone-session",
      startingDirectory: standalone,
    });
    expect((await standaloneStore.capture()).sourceHead).toEqual({ kind: "standalone" });
    await expect(lstat(join(standalone, ".git"))).rejects.toMatchObject({ code: "ENOENT" });
  });

  test("guards restore against newly ignored paths, nested repos, directories, and scope/symlink escapes", async () => {
    const { agentDirectory, repository } = await createRepository();
    const scope = join(repository, "scope");
    const outside = await temporaryDirectory("pi-git-checkpoints-outside-");
    await mkdir(join(scope, "nested"), { recursive: true });
    await mkdir(join(scope, "dir"), { recursive: true });
    await writeFile(join(scope, "nested", "in.txt"), "old\n");
    await writeFile(join(scope, "ignored.txt"), "old\n");
    await writeFile(join(scope, "blocked"), "file\n");
    await writeFile(join(scope, "dir", "inside.txt"), "old\n");
    const store = await initializeGitCheckpointStore({
      agentDirectory,
      sessionId: "guard-session",
      startingDirectory: scope,
    });
    const target = await store.capture();

    await git(join(scope, "nested"), "init", "--quiet");
    await writeFile(join(repository, ".gitignore"), "scope/ignored.txt\n");
    await writeFile(join(scope, "nested", "in.txt"), "live\n");
    await writeFile(join(scope, "ignored.txt"), "live\n");
    await rm(join(scope, "blocked"));
    await mkdir(join(scope, "blocked"));
    await writeFile(join(scope, "blocked", "keep.txt"), "keep\n");
    const safety = await store.capture();
    await rm(join(scope, "dir"), { recursive: true });
    await symlink(outside, join(scope, "dir"));

    expect(
      await store.restore({
        paths: ["scope/nested/in.txt", "scope/ignored.txt"],
        safetyTreeId: safety.treeId,
        saveUndoRecord: () => {
          throw new Error("zero-path Restore must not record undo");
        },
        targetTreeId: target.treeId,
      }),
    ).toEqual({ restoredPaths: [] });
    expect(await readFile(join(scope, "nested", "in.txt"), "utf8")).toBe("live\n");
    expect(await readFile(join(scope, "ignored.txt"), "utf8")).toBe("live\n");

    await expect(
      store.restore({
        paths: ["scope/blocked"],
        safetyTreeId: safety.treeId,
        saveUndoRecord: ignoreUndoRecord,
        targetTreeId: target.treeId,
      }),
    ).rejects.toThrow("destination is a directory");
    await expect(
      store.restore({
        paths: ["scope/dir/inside.txt"],
        safetyTreeId: safety.treeId,
        saveUndoRecord: ignoreUndoRecord,
        targetTreeId: target.treeId,
      }),
    ).rejects.toThrow("destination ancestor is a symlink");
    await expect(
      store.restore({
        paths: ["tracked.txt"],
        safetyTreeId: safety.treeId,
        saveUndoRecord: ignoreUndoRecord,
        targetTreeId: target.treeId,
      }),
    ).rejects.toThrow("outside the starting-directory scope");
    await expect(lstat(join(outside, "inside.txt"))).rejects.toMatchObject({ code: "ENOENT" });
  });

  test("restores only approved paths, rolls partial write failures back, and detects divergent undo", async () => {
    let failTrackedWrite = true;
    const { agentDirectory, repository } = await createRepository();
    const store = await initializeGitCheckpointStore({
      agentDirectory,
      effects: {
        beforeWritePath(operation, checkpointPath) {
          if (operation === "restore" && checkpointPath === "tracked.txt" && failTrackedWrite) {
            throw new Error("injected tracked write failure");
          }
        },
      },
      sessionId: "rollback-session",
      startingDirectory: repository,
    });
    await writeFile(join(repository, "a.txt"), "target a\n");
    const target = await store.capture();
    await writeFile(join(repository, "a.txt"), "safety a\n");
    await writeFile(join(repository, "tracked.txt"), "safety tracked\n");
    await writeFile(join(repository, "added.txt"), "live added\n");
    await writeFile(join(repository, "unrelated.txt"), "keep\n");
    const safety = await store.capture();

    await expect(
      store.restore({
        paths: ["a.txt", "tracked.txt"],
        safetyTreeId: safety.treeId,
        saveUndoRecord: ignoreUndoRecord,
        targetTreeId: target.treeId,
      }),
    ).rejects.toMatchObject({ operation: "restore", unrecoveredPaths: [] });
    expect(await readFile(join(repository, "a.txt"), "utf8")).toBe("safety a\n");

    failTrackedWrite = false;
    let undoRecord: GitCheckpointUndoRecord | undefined;
    expect(
      await store.restore({
        paths: ["tracked.txt", "added.txt"],
        safetyTreeId: safety.treeId,
        saveUndoRecord: (record) => {
          undoRecord = record;
        },
        targetTreeId: target.treeId,
      }),
    ).toEqual({ restoredPaths: ["added.txt", "tracked.txt"] });
    expect(await readFile(join(repository, "tracked.txt"), "utf8")).toBe("one\n");
    await expect(lstat(join(repository, "added.txt"))).rejects.toMatchObject({ code: "ENOENT" });
    expect(await readFile(join(repository, "unrelated.txt"), "utf8")).toBe("keep\n");

    await writeFile(join(repository, "tracked.txt"), "external\n");
    expect(
      await store.undo({
        allowDiverged: false,
        consumeUndoRecord: ignoreUndoRecord,
        readUndoRecord: () => undoRecord,
      }),
    ).toEqual({ kind: "diverged", paths: ["tracked.txt"] });
  });
});
