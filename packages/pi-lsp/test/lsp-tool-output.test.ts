import { expectToolOutputMatches } from "@ian-pascoe/pi-utils/tool-testing";
import { describe, expect, test } from "vite-plus/test";
import {
  LspApplyOutputSchema,
  LspCodeActionsOutputSchema,
  LspPreviewOutputSchema,
  LspReadOutputSchema,
  LspServerOutputSchema,
  LspStatusOutputSchema,
} from "../src/lsp-tool-contract.js";
import type { LspSessionFiles } from "../src/lsp-session-files.js";
import {
  boundLspStructuredFields,
  createLspToolOutput,
  type LspStructuredFields,
  LSP_STRUCTURED_CONTENT_MAX_BYTES,
} from "../src/lsp-tool-output.js";

const bytesOf = (value: LspStructuredFields) => Buffer.byteLength(JSON.stringify(value), "utf8");

function memorySessionFiles() {
  const spills: string[] = [];
  const sessionFiles: LspSessionFiles = {
    directoryPath: "/tmp/spill",
    writeResultSpill: (output) => {
      spills.push(output);
      return Promise.resolve(`/tmp/spill/${spills.length - 1}.txt`);
    },
    close: () => Promise.resolve(),
  };
  return { sessionFiles, spills };
}

describe("boundLspStructuredFields", () => {
  test("bounds oversized strings and arrays deterministically without splitting surrogates or server_preview_ids", () => {
    const ids = Array.from({ length: 30 }, (_, index) => `preview-${index}`);
    const fields = {
      results: [
        { server_id: "a", value: `a${"😀".repeat(512 * 1024)}` },
        { server_id: "b", value: Array.from({ length: 50_000 }, (_, index) => ({ index })) },
      ],
      server_preview_ids: ids,
    };
    const first = boundLspStructuredFields(fields);
    const second = boundLspStructuredFields(fields);
    expect(first.bounded).toBe(true);
    expect(first.fields).toEqual(second.fields);
    expect(bytesOf(first.fields)).toBeLessThanOrEqual(LSP_STRUCTURED_CONTENT_MAX_BYTES);
    expect(first.fields["server_preview_ids"]).toEqual(ids);
    expect(JSON.stringify(first.fields)).not.toMatch(/\\ud[89ab][0-9a-f]{2}/iu);
  });
});

const big = (length: number) => "z".repeat(length);
const paths = Array.from({ length: 200 }, (_, index) => `/repo/file-${index}.ts`);
const manifest = paths.map((path) => ({ operation: "modify" as const, path }));

const BOUNDED_OUTPUT_CASES = [
  {
    name: "read",
    schema: LspReadOutputSchema,
    fields: {
      results: [{ server_id: "ts", root_path: "/repo", value: [big(50_000)] }],
      warnings: [big(5000)],
    },
  },
  {
    name: "status",
    schema: LspStatusOutputSchema,
    fields: {
      servers: Array.from({ length: 100 }, (_, index) => ({
        server_id: `server-${index}`,
        state: "unavailable",
        root_path: "/repo",
        error: big(2000),
        languages: { typescript: [".ts"] },
      })),
      not_started: 10,
      warnings: [big(5000)],
    },
  },
  {
    name: "server",
    schema: LspServerOutputSchema,
    fields: { server_id: "ts", root_path: "/repo", capabilities: { text: big(100_000) } },
  },
  {
    name: "preview",
    schema: LspPreviewOutputSchema,
    fields: {
      preview_id: "preview-1",
      server_id: "ts",
      root_path: "/repo",
      summary: big(50_000),
      warnings: [],
      mutation_manifest: manifest,
      server_preview_ids: ["preview-1"],
    },
  },
  {
    name: "code actions",
    schema: LspCodeActionsOutputSchema,
    fields: {
      actions: Array.from({ length: 150 }, (_, index) => ({
        server_id: "ts",
        title: big(1000),
        kind: "quickfix",
        applicable: true,
        preview_id: `preview-${index}`,
        summary: big(1000),
        mutation_manifest: manifest.slice(0, 2),
      })),
      warnings: [big(5000)],
    },
  },
  {
    name: "apply",
    schema: LspApplyOutputSchema,
    fields: {
      preview_id: "preview-1",
      state: "partial_failure",
      changed_paths: paths,
      mutation_manifest: manifest,
      changed_files: paths,
      created_files: [],
      deleted_files: [],
      moved_files: [],
      message: big(50_000),
    },
  },
] as const;

describe("createLspToolOutput bounding", () => {
  test.each(BOUNDED_OUTPUT_CASES)(
    "keeps a bounded $name result valid for its output schema and spills complete data",
    async ({ name, schema, fields }) => {
      const { sessionFiles, spills } = memorySessionFiles();
      const result = await createLspToolOutput(
        "short text",
        { kind: "operation", operation: "hover", server_outcomes: [] },
        fields,
        sessionFiles,
        2000,
      );
      expectToolOutputMatches({ name: `lsp_${name}`, outputSchema: schema }, result);
      expect(result.structuredContent).toMatchObject({
        truncated: true,
        structured_truncated: true,
        spill_path: "/tmp/spill/0.txt",
      });
      expect(JSON.parse(spills[0] ?? "")).toEqual(fields);
    },
  );
});
