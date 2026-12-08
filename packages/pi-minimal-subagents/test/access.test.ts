import type { JsonValue } from "@earendil-works/pi-ai";
import { describe, expect, it } from "vite-plus/test";
import {
  createSubagentAccessBranchRecord,
  reconcileCoordinatorToolAccess,
  replaySubagentAccessBranch,
  SUBAGENT_ACCESS_ENTRY_TYPE,
} from "../src/minimal-subagents-access.js";

function accessEntry(data: JsonValue) {
  return { type: "custom" as const, customType: SUBAGENT_ACCESS_ENTRY_TYPE, data };
}

describe("Subagent Access", () => {
  it("replays the latest valid selected-branch record while ignoring invalid records", () => {
    const branch = [
      accessEntry(createSubagentAccessBranchRecord("enabled")),
      accessEntry({ version: 1, access: "unknown" }),
      accessEntry(createSubagentAccessBranchRecord("disabled")),
      accessEntry(createSubagentAccessBranchRecord("inherit")),
    ];

    expect(replaySubagentAccessBranch(branch)).toEqual({
      override: "inherit",
      diagnostics: [
        {
          entryIndex: 1,
          message: "Subagent Access branch record is invalid and was ignored",
        },
      ],
    });
    expect(replaySubagentAccessBranch(branch.slice(0, 3)).override).toBe("disabled");
  });

  it("reconciles coordinator tools idempotently while keeping existing positions and ordinary tools", () => {
    const active = ["read", "subagent_wait", "read", "subagent", "subagent_wait", "mcp_late"];
    const enabled = reconcileCoordinatorToolAccess(active, true);
    expect(enabled).toEqual([
      "read",
      "subagent_wait",
      "read",
      "subagent",
      "mcp_late",
      "agent_message",
      "subagent_status",
      "subagent_cancel",
      "subagent_delete",
    ]);
    expect(reconcileCoordinatorToolAccess(enabled, true)).toEqual(enabled);
    expect(reconcileCoordinatorToolAccess(active, false)).toEqual(["read", "read", "mcp_late"]);
  });
});
