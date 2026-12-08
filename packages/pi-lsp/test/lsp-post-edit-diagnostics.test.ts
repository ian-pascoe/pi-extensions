import { expect, test } from "vite-plus/test";
import type { ToolResultEvent } from "@earendil-works/pi-coding-agent";
import {
  appendPostEditDiagnostics,
  extractPostEditDiagnosticPaths,
} from "../src/lsp-post-edit-diagnostics.js";

function mutationEvent(overrides: Partial<ToolResultEvent> = {}): ToolResultEvent {
  const event = {
    type: "tool_result",
    toolCallId: "call-1",
    toolName: "edit",
    input: { path: "src/example.ts" },
    details: { preserved: true },
    content: [{ type: "text", text: "Edited src/example.ts" }],
    isError: false,
    ...overrides,
  };
  // SAFETY: the fixture is a structurally valid CustomToolResultEvent; the union's literal branches need stricter details types.
  return event as ToolResultEvent;
}

const verifiedManifest = [
  { operation: "modify", path: "/work/a.ts" },
  { operation: "rename", path: "/work/before.ts", destination_path: "/work/after.ts" },
  { operation: "delete", path: "/work/removed.ts" },
];
const partialApplyDetails = {
  kind: "workspace_edit_apply",
  preview_id: "preview-1",
  mutation_manifest: [],
  changed_paths: ["/work/a.ts", "/work/after.ts"],
  state: "partial_failure",
};

test("extracts changed paths from edit, write, apply_patch, and lsp_apply while rejecting errors and non-apply tools", () => {
  expect(extractPostEditDiagnosticPaths(mutationEvent())).toEqual({
    paths: [{ path: "src/example.ts" }],
    warnings: [],
  });
  expect(extractPostEditDiagnosticPaths(mutationEvent({ isError: true }))).toBeUndefined();
  expect(
    extractPostEditDiagnosticPaths(
      mutationEvent({
        toolName: "apply_patch",
        details: {
          status: "partial_failure",
          result: {
            changedFiles: ["a.ts"],
            createdFiles: ["b.ts"],
            deletedFiles: ["removed.ts"],
            movedFiles: [{ from: "before.ts", to: "after.ts" }],
            fuzz: 0,
          },
        },
      }),
    ),
  ).toEqual({
    paths: [{ path: "a.ts" }, { path: "after.ts" }, { path: "b.ts" }],
    warnings: [],
  });
  expect(
    extractPostEditDiagnosticPaths(
      mutationEvent({ toolName: "apply_patch", details: { status: "done" } }),
    ),
  ).toMatchObject({ paths: [], warnings: [expect.stringContaining("unknown Codex result shape")] });
  expect(
    extractPostEditDiagnosticPaths(
      mutationEvent({
        toolName: "lsp_apply",
        input: { preview_id: "preview-1", mutation_manifest: verifiedManifest },
        isError: true,
        details: partialApplyDetails,
      }),
    ),
  ).toEqual({
    paths: [{ path: "/work/a.ts" }, { path: "/work/after.ts" }],
    warnings: [],
  });
  expect(
    extractPostEditDiagnosticPaths(
      mutationEvent({
        toolName: "lsp_rename",
        input: { preview_id: "preview-1", mutation_manifest: verifiedManifest },
        details: { ...partialApplyDetails, state: "applied" },
      }),
    ),
  ).toBeUndefined();
});

test("preserves isError, details, and structuredContent on partial lsp_apply augmentation", async () => {
  const structuredContent = { preview_id: "preview-1", state: "partial_failure", truncated: false };
  const result = await appendPostEditDiagnostics(
    mutationEvent({
      toolName: "lsp_apply",
      input: { preview_id: "preview-1", mutation_manifest: verifiedManifest },
      details: partialApplyDetails,
      structuredContent,
      isError: true,
    }),
    async () => [{ kind: "no_diagnostics", path: "/work/a.ts" }],
    "/work",
  );
  expect(result?.isError).toBe(true);
  expect(result?.details).toBe(partialApplyDetails);
  expect(result?.structuredContent).toBe(structuredContent);
});

test("leaves the mutation result unchanged when no edited file has a configured server", async () => {
  await expect(
    appendPostEditDiagnostics(
      mutationEvent(),
      async () => [{ kind: "no_configured_server", path: "/work/README.md" }],
      "/work",
    ),
  ).resolves.toBeUndefined();
});
