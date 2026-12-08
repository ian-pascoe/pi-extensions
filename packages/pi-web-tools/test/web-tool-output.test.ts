import { readFile, rm, stat } from "node:fs/promises";
import { dirname } from "node:path";
import { DEFAULT_MAX_BYTES, DEFAULT_MAX_LINES } from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, test } from "vite-plus/test";
import { createWebToolOutput, type WebToolOutput } from "../src/web-tool-output.js";

const spillDirectories: string[] = [];

afterEach(async () => {
  await Promise.all(
    spillDirectories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })),
  );
});

async function recordSpill(result: WebToolOutput): Promise<string> {
  const path = result.truncation?.fullOutputPath;
  if (path === undefined) throw new Error("Expected Web Tool output spill");
  spillDirectories.push(dirname(path));
  return path;
}

describe("Web Tool output", () => {
  test("bounds byte- and line-truncated output and saves complete text with private permissions", async () => {
    const multibyte = "😀".repeat(DEFAULT_MAX_BYTES);
    const byteCut = await createWebToolOutput(multibyte);
    const bytePath = await recordSpill(byteCut);

    expect(Buffer.byteLength(byteCut.content)).toBeLessThanOrEqual(DEFAULT_MAX_BYTES);
    expect(await readFile(bytePath, "utf8")).toBe(multibyte);
    expect((await stat(bytePath)).mode & 0o777).toBe(0o600);
    expect((await stat(dirname(bytePath))).mode & 0o777).toBe(0o700);

    const manyLines = Array.from(
      { length: DEFAULT_MAX_LINES + 20 },
      (_, index) => `line ${index}`,
    ).join("\n");
    const lineCut = await createWebToolOutput(manyLines);
    const linePath = await recordSpill(lineCut);

    expect(lineCut.content.split("\n").length).toBeLessThanOrEqual(DEFAULT_MAX_LINES);
    expect(Buffer.byteLength(lineCut.content)).toBeLessThanOrEqual(DEFAULT_MAX_BYTES);
    expect(await readFile(linePath, "utf8")).toBe(manyLines);
  });

  test("keeps windowed continuation notes within the byte limit across digit-width alignments", async () => {
    for (const pad of [1, 23, 45]) {
      const complete = [
        "x".repeat(pad),
        ...Array.from({ length: 1_499 }, () => "y".repeat(40)),
      ].join("\n");
      const result = await createWebToolOutput(complete, {
        window: { firstLine: 8_000, totalLines: 9_499 },
      });
      await recordSpill(result);

      expect(Buffer.byteLength(result.content)).toBeLessThanOrEqual(DEFAULT_MAX_BYTES);
      expect(result.content).toContain("Use offset=");
    }
  });

  test("points past an oversized first line when more lines remain and omits offset when none do", async () => {
    const withNext = await createWebToolOutput(`${"x".repeat(DEFAULT_MAX_BYTES)}\nnext`, {
      window: { firstLine: 7, totalLines: 20 },
    });
    const path = await recordSpill(withNext);
    expect(Buffer.byteLength(withNext.content)).toBeLessThanOrEqual(DEFAULT_MAX_BYTES);
    expect(withNext.content).toContain(`Full output saved to: ${path}`);
    expect(withNext.content).toContain("offset=8");

    const singleLine = await createWebToolOutput("😀".repeat(DEFAULT_MAX_BYTES), {
      window: { firstLine: 1, totalLines: 1 },
    });
    await recordSpill(singleLine);
    expect(singleLine.content).not.toContain("Use offset=");
  });
});
