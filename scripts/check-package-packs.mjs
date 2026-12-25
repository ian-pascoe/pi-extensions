import { execFile as execFileCallback } from "node:child_process";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";
import {
  DefaultPackageManager,
  discoverAndLoadExtensions,
  loadSkills,
  SettingsManager,
} from "@earendil-works/pi-coding-agent";
import {
  getNodeProcessErrorStderr,
  hasNodeProcessErrorCode,
  parseNodeProcessError,
} from "./node-process-error.mjs";
import { applyPublishManifest, restorePublishManifest } from "./publish-manifest.mjs";
import { Type } from "typebox";
import { Value } from "typebox/value";
import { readJsonDocument, workspacePackageManifestSchema } from "./root-project-contract.mjs";

const execFile = promisify(execFileCallback);
const repositoryRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const piUtilsPackageName = "@ian-pascoe/pi-utils";

/** Consumers install the packed pi-utils, so they exercise its unreleased exports. */
function dependsOnPiUtils(manifest) {
  return manifest.dependencies?.[piUtilsPackageName] !== undefined;
}

function assertPackCondition(condition, message) {
  if (!condition) throw new Error(`Package pack check failed: ${message}`);
}

async function runCommand(command, args, options = {}) {
  try {
    return await execFile(command, args, {
      cwd: repositoryRoot,
      encoding: "utf8",
      maxBuffer: 20 * 1024 * 1024,
      ...options,
    });
  } catch (cause) {
    const processError = parseNodeProcessError(cause);
    throw new Error(
      `Package pack check command failed: ${command} ${args.join(" ")}\n${getNodeProcessErrorStderr(processError)}`,
      { cause },
    );
  }
}

async function discoverWorkspaceManifests() {
  const packagesDirectory = resolve(repositoryRoot, "packages");
  const entries = await readdir(packagesDirectory, { withFileTypes: true });
  const manifests = [];
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const manifestPath = resolve(packagesDirectory, entry.name, "package.json");
    try {
      manifests.push({
        manifest: await readJsonDocument(manifestPath, workspacePackageManifestSchema),
        packageDirectory: dirname(manifestPath),
      });
    } catch (cause) {
      if (hasNodeProcessErrorCode(parseNodeProcessError(cause), "ENOENT")) continue;
      throw cause;
    }
  }
  manifests.sort((left, right) => left.manifest.name.localeCompare(right.manifest.name));
  assertPackCondition(
    manifests.length === 19,
    `expected 19 workspace manifests, found ${manifests.length}`,
  );
  return manifests;
}

const packResultSchema = Type.Object({
  name: Type.String(),
  filename: Type.String(),
  files: Type.Array(Type.Object({ path: Type.String() })),
});

/** `npm pack --json` prints an array with one result per packed package. */
function parsePackJson(stdout, packageName) {
  const results = JSON.parse(stdout);
  assertPackCondition(
    Array.isArray(results) &&
      results.length === 1 &&
      Value.Check(packResultSchema, results[0]) &&
      results[0].name === packageName,
    `${packageName} returned invalid npm pack JSON`,
  );
  return results[0];
}

/**
 * Packs one workspace the way the release publishes it. npm ignores `publishConfig` field
 * overrides, so the release rewrites the manifest with `publish-manifest.mjs apply` and publishes
 * that. This applies it in place for the pack, whose real `prepack` builds and checks it, then
 * restores it and asserts the manifest on disk is byte-identical to before.
 */
async function packWorkspace(manifest, packageDirectory, packDirectory) {
  const manifestPath = resolve(packageDirectory, "package.json");
  const manifestBefore = await readFile(manifestPath);
  // Restore only what this run applied: a stale backup from an earlier run is not ours to restore.
  const { handled: applied } = await applyPublishManifest(packageDirectory);
  let stdout;
  try {
    ({ stdout } = await runCommand("npm", ["pack", "--json", "--pack-destination", packDirectory], {
      cwd: packageDirectory,
    }));
  } finally {
    if (applied) await restorePublishManifest(packageDirectory);
  }
  assertPackCondition(
    manifestBefore.equals(await readFile(manifestPath)),
    `${manifest.name} manifest changed during the pack`,
  );
  return parsePackJson(stdout, manifest.name);
}

function validatePackedFileList(packageName, files) {
  const paths = files.map((file) => file.path).sort();
  if (packageName === piUtilsPackageName) {
    for (const requiredPath of [
      "LICENSE",
      "README.md",
      "dist/index.d.ts",
      "dist/index.js",
      "dist/pi-agent-session-discovery.d.ts",
      "dist/pi-agent-session-discovery.js",
      "dist/layered-settings.d.ts",
      "dist/layered-settings.js",
      "dist/evidence.d.ts",
      "dist/evidence.js",
      "dist/token-calibration.d.ts",
      "dist/token-calibration.js",
      "dist/settings-menu.d.ts",
      "dist/settings-menu.js",
      "dist/settings-command.d.ts",
      "dist/settings-command.js",
      "package.json",
    ]) {
      assertPackCondition(paths.includes(requiredPath), `${packageName} omits ${requiredPath}`);
    }
    for (const path of paths) {
      assertPackCondition(
        path === "LICENSE" ||
          path === "README.md" ||
          path === "package.json" ||
          path.startsWith("dist/"),
        `${packageName} unexpectedly packs ${path}`,
      );
    }
    return;
  }

  const packageSlug = packageName.split("/").at(-1);
  const requiredPaths = [
    "LICENSE",
    "README.md",
    "package.json",
    `skills/${packageSlug}/SKILL.md`,
    "src/index.ts",
  ];
  for (const requiredPath of requiredPaths) {
    assertPackCondition(paths.includes(requiredPath), `${packageName} omits ${requiredPath}`);
  }
  for (const path of paths) {
    const allowed =
      path === "LICENSE" ||
      path === "README.md" ||
      path === "package.json" ||
      path.startsWith("skills/") ||
      path.startsWith("src/");
    assertPackCondition(allowed, `${packageName} unexpectedly packs ${path}`);
  }
}

function validatePackedManifest(sourceManifest, packedManifest, piUtilsVersion) {
  const packageName = sourceManifest.name;
  for (const field of [
    "name",
    "version",
    "license",
    "author",
    "description",
    "homepage",
    "bugs",
    "repository",
  ]) {
    assertPackCondition(
      JSON.stringify(packedManifest[field]) === JSON.stringify(sourceManifest[field]),
      `${packageName} changes manifest field ${field}`,
    );
  }
  // `publish-manifest.mjs apply` lifts publishConfig overrides to the top level and leaves only registry options.
  const publishConfig = sourceManifest.publishConfig ?? {};
  const appliedOverrides = Object.keys(publishConfig).filter(
    (key) => JSON.stringify(packedManifest[key]) === JSON.stringify(publishConfig[key]),
  );
  const registryOptions = Object.fromEntries(
    Object.entries(publishConfig).filter(([key]) => !appliedOverrides.includes(key)),
  );
  assertPackCondition(
    JSON.stringify(packedManifest.publishConfig ?? {}) === JSON.stringify(registryOptions),
    `${packageName} changes manifest field publishConfig`,
  );
  assertPackCondition(packedManifest.private === false, `${packageName} is not publishable`);
  if (packageName === piUtilsPackageName) {
    assertPackCondition(
      packedManifest.main === "./dist/index.js" &&
        packedManifest.types === "./dist/index.d.ts" &&
        packedManifest.exports?.["."]?.import === "./dist/index.js" &&
        packedManifest.exports?.["."]?.types === "./dist/index.d.ts" &&
        packedManifest.exports?.["./pi-agent-session-discovery"]?.import ===
          "./dist/pi-agent-session-discovery.js" &&
        packedManifest.exports?.["./pi-agent-session-discovery"]?.types ===
          "./dist/pi-agent-session-discovery.d.ts" &&
        packedManifest.exports?.["./layered-settings"]?.import === "./dist/layered-settings.js" &&
        packedManifest.exports?.["./layered-settings"]?.types === "./dist/layered-settings.d.ts" &&
        packedManifest.exports?.["./evidence"]?.import === "./dist/evidence.js" &&
        packedManifest.exports?.["./evidence"]?.types === "./dist/evidence.d.ts" &&
        packedManifest.exports?.["./token-calibration"]?.import === "./dist/token-calibration.js" &&
        packedManifest.exports?.["./token-calibration"]?.types ===
          "./dist/token-calibration.d.ts" &&
        packedManifest.exports?.["./settings-menu"]?.import === "./dist/settings-menu.js" &&
        packedManifest.exports?.["./settings-menu"]?.types === "./dist/settings-menu.d.ts" &&
        packedManifest.exports?.["./settings-command"]?.import === "./dist/settings-command.js" &&
        packedManifest.exports?.["./settings-command"]?.types === "./dist/settings-command.d.ts",
      `${packageName} has an invalid compiled library entrypoint`,
    );
    assertPackCondition(
      // npm keeps the prepack script in the packed manifest, so only the build script is asserted.
      packedManifest.scripts?.build,
      `${packageName} omits its compiled library scripts`,
    );
    assertPackCondition(!packedManifest.pi, `${packageName} must not register a Pi extension`);
    return;
  }
  if (dependsOnPiUtils(sourceManifest)) {
    assertPackCondition(
      packedManifest.dependencies?.[piUtilsPackageName] === `^${piUtilsVersion}`,
      `${packageName} has an invalid ${piUtilsPackageName} dependency`,
    );
  }
  assertPackCondition(
    JSON.stringify(packedManifest.pi?.extensions) === JSON.stringify(["./src/index.ts"]),
    `${packageName} has an invalid pi.extensions contract`,
  );
  assertPackCondition(
    JSON.stringify(packedManifest.pi?.skills) === JSON.stringify(["./skills"]),
    `${packageName} has an invalid pi.skills contract`,
  );
  assertPackCondition(!("bin" in packedManifest), `${packageName} contains a bin`);
  assertPackCondition(!packedManifest.scripts?.build, `${packageName} contains a build script`);
  assertPackCondition(
    !packedManifest.scripts?.["build:cli"],
    `${packageName} contains a build:cli script`,
  );
  assertPackCondition(!packedManifest.scripts?.prepack, `${packageName} contains a prepack script`);
  for (const forbiddenField of ["main", "types", "exports"]) {
    assertPackCondition(
      !(forbiddenField in packedManifest),
      `${packageName} contains ${forbiddenField}`,
    );
  }
}

async function assertTarballLoads(packageName, tarballPath, dependencyTarballs = []) {
  const installDirectory = await mkdtemp(resolve(tmpdir(), "pi-package-install-"));
  const agentDirectory = await mkdtemp(resolve(tmpdir(), "pi-package-agent-"));
  try {
    await writeFile(
      resolve(installDirectory, "package.json"),
      JSON.stringify({ name: "pi-package-pack-check", private: true, type: "module" }),
    );
    await runCommand(
      "npm",
      [
        "install",
        ...dependencyTarballs,
        tarballPath,
        "--legacy-peer-deps",
        "--package-lock=false",
        "--no-audit",
        "--no-fund",
      ],
      { cwd: installDirectory },
    );
    const installedPackageDirectory = resolve(
      installDirectory,
      "node_modules",
      ...packageName.split("/"),
    );
    if (packageName === piUtilsPackageName) {
      const piUtils = await import(
        pathToFileURL(resolve(installedPackageDirectory, "dist/index.js")).href
      );
      assertPackCondition(
        piUtils.stripControlCharacters("a\u0007b\r\nc") === "ab\nc",
        `${packageName} installed entrypoint returned an invalid control-character result`,
      );
      return;
    }
    const entrypoint = resolve(installedPackageDirectory, "src/index.ts");
    const result = await discoverAndLoadExtensions([entrypoint], installDirectory, agentDirectory);
    assertPackCondition(
      result.errors.length === 0,
      `${packageName} installed entrypoint errors: ${JSON.stringify(result.errors)}`,
    );
    assertPackCondition(
      result.extensions.length === 1,
      `${packageName} installed entrypoint did not load exactly once`,
    );
    assertPackCondition(
      result.extensions[0]?.resolvedPath === entrypoint,
      `${packageName} resolved the wrong installed entrypoint`,
    );
    const resources = await new DefaultPackageManager({
      agentDir: agentDirectory,
      cwd: installDirectory,
      settingsManager: SettingsManager.inMemory(),
    }).resolveExtensionSources([installedPackageDirectory], { temporary: true });
    assertPackCondition(
      resources.skills.length === 1 &&
        resources.skills[0]?.path ===
          resolve(installedPackageDirectory, "skills", packageName.split("/").at(-1), "SKILL.md"),
      `${packageName} installed package did not expose its configuration skill`,
    );
    const loadedSkills = loadSkills({
      agentDir: agentDirectory,
      cwd: installDirectory,
      includeDefaults: false,
      skillPaths: resources.skills.map(({ path }) => path),
    });
    assertPackCondition(
      loadedSkills.diagnostics.length === 0 &&
        loadedSkills.skills.length === 1 &&
        loadedSkills.skills[0]?.name === packageName.split("/").at(-1),
      `${packageName} installed configuration skill did not load cleanly`,
    );
    assertPackCondition(
      loadedSkills.skills[0]?.disableModelInvocation === true,
      `${packageName} configuration skill must set disable-model-invocation: true`,
    );
  } finally {
    await Promise.all([
      rm(installDirectory, { recursive: true, force: true }),
      rm(agentDirectory, { recursive: true, force: true }),
    ]);
  }
}

const packDirectory = await mkdtemp(resolve(tmpdir(), "pi-package-packs-"));
try {
  const workspaces = (await discoverWorkspaceManifests()).sort((left, right) => {
    if (left.manifest.name === piUtilsPackageName) return -1;
    if (right.manifest.name === piUtilsPackageName) return 1;
    return left.manifest.name.localeCompare(right.manifest.name);
  });
  const piUtilsVersion = workspaces.find(({ manifest }) => manifest.name === piUtilsPackageName)
    ?.manifest.version;
  assertPackCondition(piUtilsVersion !== undefined, `workspace omits ${piUtilsPackageName}`);
  const piUtilsWorkspace = workspaces.find(({ manifest }) => manifest.name === piUtilsPackageName);
  const extensionWorkspaces = workspaces.filter(
    ({ manifest }) => manifest.name !== piUtilsPackageName,
  );
  assertPackCondition(piUtilsWorkspace !== undefined, `workspace omits ${piUtilsPackageName}`);
  let piUtilsTarballPath;
  async function verifyWorkspace({ manifest, packageDirectory }) {
    const packed = await packWorkspace(manifest, packageDirectory, packDirectory);
    validatePackedFileList(manifest.name, packed.files);
    const tarballPath = resolve(packDirectory, basename(packed.filename));
    if (manifest.name === piUtilsPackageName) piUtilsTarballPath = tarballPath;
    const packedManifestText = (
      await runCommand("tar", ["-xOf", tarballPath, "package/package.json"])
    ).stdout;
    validatePackedManifest(manifest, JSON.parse(packedManifestText), piUtilsVersion);
    const consumesPiUtils = dependsOnPiUtils(manifest);
    assertPackCondition(
      !consumesPiUtils || piUtilsTarballPath !== undefined,
      `${manifest.name} was packed before ${piUtilsPackageName}`,
    );
    await assertTarballLoads(
      manifest.name,
      tarballPath,
      consumesPiUtils && piUtilsTarballPath !== undefined ? [piUtilsTarballPath] : [],
    );
    if (manifest.name !== piUtilsPackageName) await rm(tarballPath, { force: true });
  }
  await verifyWorkspace(piUtilsWorkspace);
  const concurrency = 4;
  let nextIndex = 0;
  await Promise.all(
    Array.from({ length: Math.min(concurrency, extensionWorkspaces.length) }, async () => {
      while (nextIndex < extensionWorkspaces.length) {
        const current = extensionWorkspaces[nextIndex++];
        if (current) await verifyWorkspace(current);
      }
    }),
  );
} finally {
  await rm(packDirectory, { recursive: true, force: true });
}

console.log(
  "Validated nineteen package tarballs, eighteen source entrypoints, package skills, and the shared utility.",
);
