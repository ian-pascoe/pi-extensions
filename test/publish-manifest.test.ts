/**
 * `scripts/publish-manifest.mjs` lifts a package's `publishConfig` field overrides to the top level
 * for release, because npm honours only registry options there.
 */
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";
import {
  applyPublishManifest,
  checkPublishManifest,
  originalManifestFileName,
  restorePublishManifest,
} from "../scripts/publish-manifest.mjs";

const realPiUtilsManifest = fileURLToPath(
  new URL("../packages/pi-utils/package.json", import.meta.url),
);

describe("publish-manifest", () => {
  let root: string;
  let packageDirectory: string;

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "publish-manifest-"));
    packageDirectory = join(root, "library");
    await mkdir(packageDirectory);
  });

  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  it("publishes dist entrypoints for every export of pi-utils and restores byte for byte", async () => {
    const realText = await readFile(realPiUtilsManifest, "utf8");
    await copyFile(realPiUtilsManifest, join(packageDirectory, "package.json"));

    await expect(checkPublishManifest(packageDirectory)).rejects.toThrow(
      /does not match its publishConfig overrides/u,
    );
    expect(await applyPublishManifest(packageDirectory)).toEqual({ handled: true });
    // Applying a second time is a no-op and keeps the original backup intact.
    expect(await applyPublishManifest(packageDirectory)).toEqual({ handled: false });
    await checkPublishManifest(packageDirectory);

    const applied = JSON.parse(await readFile(join(packageDirectory, "package.json"), "utf8"));
    expect(applied.main).toBe("./dist/index.js");
    expect(applied.types).toBe("./dist/index.d.ts");
    for (const [subpath, target] of Object.entries(applied.exports)) {
      expect(JSON.stringify(target), subpath).not.toContain("/src/");
      expect(JSON.stringify(target), subpath).toContain("./dist/");
    }
    expect(applied.publishConfig).toEqual({ access: "public", provenance: true });

    expect(await restorePublishManifest(packageDirectory)).toEqual({ handled: true });
    expect(await readFile(join(packageDirectory, "package.json"), "utf8")).toBe(realText);
  });

  it("refuses to overwrite a kept original or accept unknown publishConfig keys", async () => {
    const manifestPath = join(packageDirectory, "package.json");
    await copyFile(realPiUtilsManifest, manifestPath);
    await writeFile(join(packageDirectory, originalManifestFileName), "stale");

    await expect(applyPublishManifest(packageDirectory)).rejects.toThrow(/run restore first/u);

    await rm(join(packageDirectory, originalManifestFileName));
    await writeFile(
      manifestPath,
      JSON.stringify({
        name: "@example/library",
        publishConfig: { directory: "dist", access: "public" },
      }),
    );
    await expect(applyPublishManifest(packageDirectory)).rejects.toThrow(
      /publishConfig\.directory is neither an overridable field/u,
    );
  });
});
