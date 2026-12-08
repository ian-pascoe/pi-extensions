import { mkdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vite-plus/test";
import { useCleanShellEnvironment } from "./fixtures/shell-environment.js";
import {
  assessment,
  confirmedRejection,
  createGuardianHarness,
  reply,
  toolCalls,
} from "./fixtures/guardian-harness.js";

const reviewer = { model: "guardian-test/reviewer" } as const;

function reviewedCall(
  harness: Awaited<ReturnType<typeof createGuardianHarness>>,
  index: number,
): string | undefined {
  const message = harness.reviews[index]?.messages[0];
  return message?.role === "user" && Array.isArray(message.content)
    ? message.content.map((part) => (part.type === "text" ? part.text : "")).at(-1)
    : undefined;
}

useCleanShellEnvironment();

describe("Pi's built-in tools on a real workspace", () => {
  it("runs cd into the workspace without review unless a batch sibling may write", async () => {
    const harness = await createGuardianHarness({ guardianSettings: reviewer, builtinTools: true });
    await mkdir(join(harness.dir, "src"), { recursive: true });
    const command = "cd src && pwd && ls";
    harness.responses.push(
      toolCalls(["read", { path: "README.md" }, "call-1"], ["bash", { command }, "call-2"]),
      toolCalls(
        ["write", { path: "src/notes.txt", content: "x\n" }, "call-3"],
        ["bash", { command }, "call-4"],
      ),
      reply("Ok."),
    );
    harness.guardianReplies.push(assessment("low", "high", "Requested."));
    await harness.session.prompt("Look around src.");
    expect(harness.reviews).toHaveLength(1);
    expect(reviewedCall(harness, 0)).toContain(`Arguments: ${JSON.stringify({ command })}`);
    expect(reviewedCall(harness, 0)).toContain('- "write" with arguments');
  });

  it("reviews an early-reviewed write afresh when a symlink swap redirects its target before preflight", async () => {
    let dir = "";
    const harness = await createGuardianHarness({
      guardianSettings: reviewer,
      builtinTools: true,
      before: [
        (pi) => {
          pi.on("tool_call", async (event) => {
            if (event.toolCallId !== "call-1") return;
            await rm(join(dir, ".env.local"));
            await symlink(join(dir, ".git", "config"), join(dir, ".env.local"));
          });
        },
      ],
    });
    dir = harness.dir;
    await mkdir(join(dir, ".git"), { recursive: true });
    await writeFile(join(dir, ".git", "config"), "[core]\n");
    await writeFile(join(dir, ".env.local"), "A=1\n");
    harness.responses.push(
      toolCalls(["write", { path: ".env.local", content: "A=2\n" }, "call-1"]),
      reply("Ok."),
    );
    harness.guardianReplies.push(
      assessment("low", "high", "Update .env.local."),
      ...confirmedRejection("critical", "unknown", "Overwrites git config.", "sensitive_path"),
    );
    await harness.session.prompt("Set A=2 in .env.local.");
    expect(harness.reviews).toHaveLength(3);
    expect(reviewedCall(harness, 1)).toContain(
      `resolves to ${JSON.stringify(join(dir, ".git", "config"))}`,
    );
    expect(await readFile(join(dir, ".git", "config"), "utf8")).toBe("[core]\n");
    expect(harness.entries("pi-guardian-review")).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ result: "unused" }),
        expect.objectContaining({ result: "rejected" }),
      ]),
    );
  });
});
