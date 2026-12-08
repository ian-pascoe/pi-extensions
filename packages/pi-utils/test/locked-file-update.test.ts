import { lstat, mkdtemp, readFile, readdir, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import lockfile from "proper-lockfile";
import { afterEach, describe, expect, test } from "vite-plus/test";
import { updateFileLocked } from "../src/locked-file-update.js";

const temporaryDirectories: string[] = [];

async function createDirectory(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), "pi-utils-locked-file-"));
  temporaryDirectories.push(directory);
  return directory;
}

afterEach(async () => {
  await Promise.all(
    temporaryDirectories.splice(0).map((directory) => rm(directory, { recursive: true })),
  );
});

describe("locked file update", () => {
  test("creates missing parent with 0600 mode and leaves file untouched on decline or throw", async () => {
    const directory = await createDirectory();
    const path = join(directory, "nested", "settings.json");

    await expect(updateFileLocked(path, (current) => `${current ?? "new"}\n`)).resolves.toBe(true);
    await expect(readFile(path, "utf8")).resolves.toBe("new\n");
    expect((await stat(path)).mode & 0o777).toBe(0o600);

    await expect(updateFileLocked(path, () => undefined)).resolves.toBe(false);
    await expect(
      updateFileLocked(path, () => {
        throw new Error("invalid");
      }),
    ).rejects.toThrow("invalid");
    await expect(readFile(path, "utf8")).resolves.toBe("new\n");
    expect(await readdir(join(directory, "nested"))).toEqual(["settings.json"]);
  });

  test("replaces a symlink target instead of the link", async () => {
    const directory = await createDirectory();
    const target = join(directory, "real.json");
    const path = join(directory, "settings.json");
    await writeFile(target, "old");
    await symlink(target, path);

    await updateFileLocked(path, () => "new");
    expect((await lstat(path)).isSymbolicLink()).toBe(true);
    await expect(readFile(target, "utf8")).resolves.toBe("new");
  });

  test("waits for Pi's settings lock and re-reads under it", async () => {
    const path = join(await createDirectory(), "settings.json");
    await writeFile(path, "stale");
    const release = await lockfile.lock(path, { realpath: false });

    const pending = updateFileLocked(path, (current) => `${current}+update`);
    await writeFile(path, "fresh");
    await release();
    await pending;

    await expect(readFile(path, "utf8")).resolves.toBe("fresh+update");
  });
});
