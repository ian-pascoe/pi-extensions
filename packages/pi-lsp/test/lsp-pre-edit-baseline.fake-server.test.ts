import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, test } from "vite-plus/test";
import { closeExtensionSessions, startExtensionSession } from "./extension-session.js";

const fakeServerPath = fileURLToPath(new URL("fixtures/fake-lsp-server.mjs", import.meta.url));

afterEach(closeExtensionSessions);

/** A pull-only fake server reporting one finding per `diag:<severity>:<code>:<message>` marker. */
function contentServer(environment: Record<string, string> = {}) {
  return {
    command: process.execPath,
    args: [fakeServerPath],
    environment: { FAKE_DIAGNOSTICS: "content", FAKE_PUSH: "none", ...environment },
    languages: [{ extensions: [".ts"], languageId: "typescript" }],
  };
}

function startContentSession(
  files: Readonly<Record<string, string>>,
  options: {
    readonly servers?: Readonly<Record<string, ReturnType<typeof contentServer>>>;
    readonly budgetMs?: number;
  } = {},
) {
  return startExtensionSession({
    files,
    lspSettings: {
      timeouts: { diagnosticsMs: 2_000, initializeMs: 5_000, requestMs: 10_000 },
      servers: options.servers ?? { fake: contentServer() },
    },
    effects: options.budgetMs === undefined ? {} : { dependentScanBudgetMs: options.budgetMs },
  });
}

const warnings = [
  "const a = 1; // diag:warning:w1:old warning one",
  "const b = 2; // diag:warning:w2:old warning two",
  "const c = 3;",
  "",
].join("\n");

// Every test below starts a fake language server process, so each sets a 30 s timeout above the 20 s default.
describe("Post-edit Diagnostics against the changed file's Pre-edit Baseline", () => {
  test("lists only the finding an edit introduced and counts unchanged ones", async () => {
    const session = await startContentSession({ "src/a.ts": warnings });
    const text = await session.edit({
      toolCallId: "edit",
      path: "src/a.ts",
      oldText: "const c = 3;",
      newText: "const c = 3; // diag:warning:w3:new warning",
    });

    expect(text).toContain("new warning");
    expect(text).not.toContain("old warning one");
    expect(text).toContain("unchanged: 2 warnings");
  }, 30_000);

  test("lists a server's findings in full when its baseline pull ran out of time", async () => {
    const session = await startContentSession(
      { "src/a.ts": warnings },
      {
        servers: {
          fake: contentServer(),
          slow: contentServer({ FAKE_DELAY_FIRST_DIAGNOSTICS: "1" }),
        },
        budgetMs: 1_000,
      },
    );
    const text = await session.edit({
      toolCallId: "edit",
      path: "src/a.ts",
      oldText: "const c = 3;",
      newText: "const c = 4;",
    });

    // `fake` answered in time, so its findings are compared; `slow` has no baseline.
    expect(text).toContain("[slow] fake(w1): old warning one");
    expect(text).toContain("[slow] fake(w2): old warning two");
    expect(text).toContain("unchanged: 2 warnings");
    expect(text).toContain("no pre-edit baseline from slow");
  }, 30_000);

  test("compares a push-only server's findings once it has published", async () => {
    const session = await startContentSession(
      { "src/a.ts": warnings },
      { servers: { pushOnly: contentServer({ FAKE_NO_PULL: "1", FAKE_PUSH: "each" }) } },
    );
    const added = "const d = 4; // diag:warning:w3:first new warning";
    const first = await session.edit({
      toolCallId: "first-edit",
      path: "src/a.ts",
      oldText: "const c = 3;",
      newText: `const c = 3;\n${added}`,
    });
    expect(first).toContain("first new warning");

    const second = await session.edit({
      toolCallId: "second-edit",
      path: "src/a.ts",
      oldText: "const c = 3;",
      newText: "const c = 3; // diag:error:e1:second new error",
    });
    expect(second).toContain("second new error");
    expect(second).not.toContain("first new warning");
    expect(second).toContain("unchanged: 3 warnings");
  }, 30_000);
});
