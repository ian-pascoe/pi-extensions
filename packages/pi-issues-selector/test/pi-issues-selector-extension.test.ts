import type {
  AutocompleteProviderFactory,
  ExecResult,
  ExtensionAPI,
  ExtensionContext,
  InputEvent,
  InputEventResult,
  SessionStartEvent,
} from "@earendil-works/pi-coding-agent";
import { CombinedAutocompleteProvider, type AutocompleteProvider } from "@earendil-works/pi-tui";
import { describe, expect, test, vi } from "vite-plus/test";
import issuesSelectorExtension from "../src/index.js";

type Handler = (
  event: InputEvent | SessionStartEvent,
  context: ExtensionContext,
) => InputEventResult | void | Promise<InputEventResult | void>;

const GITHUB_REMOTE = "remote.origin.url git@github.com:acme/widgets.git\n";
const GITLAB_REMOTE = "remote.origin.url git@gitlab.com:group/sub/project.git\n";
const ok = (payload: readonly object[]): ExecResult => ({
  stdout: JSON.stringify(payload),
  stderr: "",
  code: 0,
  killed: false,
  truncated: false,
});

function createHarness() {
  const handlers = new Map<string, Handler>();
  const factories: AutocompleteProviderFactory[] = [];
  const calls: Array<{ command: string; args: string[] }> = [];
  const notices: string[] = [];
  const state = {
    remotes: GITHUB_REMOTE,
    gh: ok([
      { number: 31, title: "Fix login redirect", state: "open" },
      { number: 3, title: "Crash on startup", state: "closed" },
      { number: 311, title: "Draft: settings page", state: "open", draft: true, pull_request: {} },
      { number: 2, title: "Login page typo", state: "open" },
    ]),
    glab: ok([{ id: 1, iid: 31, title: "Fix login redirect", state: "opened" }]),
    glabMrs: ok([{ id: 2, iid: 4, title: "Login rewrite", state: "opened", draft: false }]),
  };

  const api = {
    on: (name: string, handler: Handler) => handlers.set(name, handler),
    exec: async (command: string, args: string[]) => {
      calls.push({ command, args });
      if (command === "git")
        return {
          stdout: state.remotes,
          stderr: "",
          code: state.remotes ? 0 : 1,
          killed: false,
          truncated: false,
        };
      if (command === "glab")
        return args[3]?.includes("/merge_requests?") ? state.glabMrs : state.glab;
      return state.gh;
    },
  };
  // oxlint-disable-next-line anti-slop/no-chained-type-assertions -- SAFETY: Boundary harness supplying the ExtensionAPI members used by the extension.
  issuesSelectorExtension(api as unknown as ExtensionAPI);

  const emit = (event: InputEvent | SessionStartEvent) => {
    const context = {
      mode: "tui" as const,
      cwd: "/work/project",
      hasUI: true,
      ui: {
        addAutocompleteProvider: (factory: AutocompleteProviderFactory) => factories.push(factory),
        notify: (message: string) => notices.push(message),
      },
    };
    // oxlint-disable-next-line anti-slop/no-chained-type-assertions -- SAFETY: Boundary context supplying the members read by the handlers.
    return handlers.get(event.type)!(event, context as unknown as ExtensionContext);
  };

  const provider = async (
    base: AutocompleteProvider = new CombinedAutocompleteProvider([], "/tmp", null),
  ) => {
    factories.length = 0;
    await emit({ type: "session_start", reason: "startup" });
    return factories.reduce((current, wrap) => wrap(current), base);
  };

  return { state, calls, notices, emit, provider };
}

const suggest = (provider: AutocompleteProvider, line: string) =>
  provider.getSuggestions([line], 0, line.length, { signal: new AbortController().signal });

describe("Pi Issues Selector extension", () => {
  test("ranks exact issue numbers first, fuzzy-matches titles, and ignores unsupported sigils or !=", async () => {
    const h = createHarness();
    const provider = await h.provider();

    expect((await suggest(provider, "see #3"))?.items.map((i) => i.value)).toEqual([
      "#3",
      "#31",
      "#311",
    ]);
    const match = await suggest(provider, "see #login");
    expect(match?.items.map((i) => i.value)).toEqual(["#2", "#31"]);
    expect(
      provider.applyCompletion(["see #login"], 0, 10, match!.items[0]!, match!.prefix),
    ).toEqual({
      lines: ["see #2 "],
      cursorLine: 0,
      cursorCol: 7,
    });
    expect(await suggest(provider, "see !")).toBeNull();
    h.state.remotes = GITLAB_REMOTE;
    expect(await suggest(provider, "a !=")).toBeNull();
    expect(h.calls.filter((c) => c.command === "gh")).toHaveLength(1);
    expect(h.calls.filter((c) => c.command === "glab")).toHaveLength(0);
  });

  test("keeps GitLab # and ! caches separate and delegates bash-mode ! input to wrapped provider", async () => {
    const h = createHarness();
    h.state.remotes = GITLAB_REMOTE;
    const answer = { prefix: "src", items: [{ value: "src/", label: "src/" }] };
    const getSuggestions = vi.fn(async () => answer);
    const provider = await h.provider({
      getSuggestions,
      applyCompletion: () => ({ lines: [], cursorLine: 0, cursorCol: 0 }),
    });

    expect(await suggest(provider, "!ls !")).toBe(answer);
    expect(await suggest(provider, "  !ls !4")).toBe(answer);
    expect(getSuggestions).toHaveBeenCalledTimes(2);
    expect(h.calls.filter((c) => c.command === "glab")).toHaveLength(0);

    await suggest(provider, "see #");
    await suggest(provider, "see !");
    await suggest(provider, "see #3");
    await suggest(provider, "see !4");
    expect(h.calls.filter((c) => c.command === "glab").map((c) => c.args[3])).toEqual([
      "projects/group%2Fsub%2Fproject/issues?state=all&order_by=updated_at&sort=desc&per_page=100",
      "projects/group%2Fsub%2Fproject/merge_requests?state=all&order_by=updated_at&sort=desc&per_page=100",
    ]);
  });

  test("notifies once per host per session on needs-cli and stays silent on other failures", async () => {
    const h = createHarness();
    h.state.gh = { stdout: "", stderr: "gh: auth login", code: 4, killed: false, truncated: false };
    const provider = await h.provider();
    await suggest(provider, "see #");
    await suggest(provider, "see #1");
    expect(h.notices).toHaveLength(1);
    expect(h.notices[0]).toContain("github.com");
    await suggest(await h.provider(), "see #");
    expect(h.notices).toHaveLength(2);

    const quiet = createHarness();
    quiet.state.gh = {
      stdout: "",
      stderr: "gh: rate limit",
      code: 1,
      killed: false,
      truncated: false,
    };
    expect(await suggest(await quiet.provider(), "see #")).toBeNull();
    expect(quiet.notices).toEqual([]);
  });

  test("skips spawning git on input text that cannot hold an issue reference", async () => {
    const h = createHarness();
    expect(
      await h.emit({ type: "input", source: "interactive", text: "No #hash, #0, or !x" }),
    ).toEqual({
      action: "continue",
    });
    expect(h.calls).toEqual([]);
  });
});
