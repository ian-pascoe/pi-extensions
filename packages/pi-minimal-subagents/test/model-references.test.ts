import { describe, expect, test } from "vite-plus/test";
import {
  buildSubagentModelCatalogue,
  transformSubagentModelReferences,
} from "../src/minimal-subagents-model-references.js";

const modelLink = (typed: string, model: string): string =>
  `[%${typed}](model://${model} "Subagent model: model=${model}")`;
const roleLink = (role: string): string =>
  `[%${role}](model-role://${role} "Subagent model role: role=${role}")`;
const levelLink = (typed: string, model: string, level: string): string =>
  `[%${typed}](model://${model} "Subagent model: model=${model}, thinking_level=${level}")`;

describe("Subagent Model References", () => {
  test("resolves full id > role > unique bare id, leaves ambiguous bare ids literal, and is idempotent", () => {
    const catalogue = buildSubagentModelCatalogue({
      eligibleModelIds: [
        "anthropic/claude-opus-5-5",
        "anthropic/claude-haiku-5-5",
        "opencode-go/claude-haiku-5-5",
        "openrouter/anthropic/claude-fable-5",
        "anthropic/claude-fable-5",
        "local/large",
      ],
      models: [],
      modelRoles: [
        { name: "large", model: "anthropic/claude-opus-5-5", thinkingLevel: "high" },
        { name: "anthropic/claude-opus-5-5", model: "local/large" },
      ],
    });

    const once = transformSubagentModelReferences(
      "Use %large, %claude-opus-5-5, %anthropic/claude-opus-5-5, %anthropic/claude-fable-5, and %claude-haiku-5-5.",
      catalogue,
    );
    expect(once).toBe(
      `Use ${roleLink("large")}, ${modelLink("claude-opus-5-5", "anthropic/claude-opus-5-5")}, ${modelLink("anthropic/claude-opus-5-5", "anthropic/claude-opus-5-5")}, ${modelLink("anthropic/claude-fable-5", "anthropic/claude-fable-5")}, and %claude-haiku-5-5.`,
    );
    expect(transformSubagentModelReferences(once, catalogue)).toBe(once);
  });

  test("respects prose boundaries, code spans, and link-safe catalogue filtering", () => {
    const catalogue = buildSubagentModelCatalogue({
      eligibleModelIds: [
        "anthropic/claude-opus-5-5",
        "custom/my model",
        "custom/a(b)",
        "cloudflare-workers-ai/@cf/meta/llama-3.1-8b",
        "openrouter/~anthropic/claude-fable-latest",
        "openrouter/~openai/gpt-latest",
      ],
      models: [],
      modelRoles: [
        { name: "large", model: "anthropic/claude-opus-5-5" },
        { name: "UI design", model: "anthropic/claude-opus-5-5" },
      ],
    });
    expect(catalogue.roles.map((role) => role.name)).toEqual(["large"]);
    expect(catalogue.models.map(({ model }) => model)).not.toContain("custom/my model");
    expect(catalogue.models.map(({ model }) => model)).not.toContain("custom/a(b)");

    const large = roleLink("large");
    for (const [input, output] of [
      ["(%large)", `(${large})`],
      ["Use %large.", `Use ${large}.`],
      ["50%large", "50%large"],
      ["%large-ish", "%large-ish"],
      ["\\%large", "\\%large"],
      ["`%large`", "`%large`"],
      ["```\n%large\n```", "```\n%large\n```"],
      ["%Large", "%Large"],
      [
        "%@cf/meta/llama-3.1-8b",
        modelLink("@cf/meta/llama-3.1-8b", "cloudflare-workers-ai/@cf/meta/llama-3.1-8b"),
      ],
      [
        "Try %~anthropic/claude-fable-latest or %~openai/gpt-latest.",
        `Try ${modelLink("~anthropic/claude-fable-latest", "openrouter/~anthropic/claude-fable-latest")} or ${modelLink("~openai/gpt-latest", "openrouter/~openai/gpt-latest")}.`,
      ],
    ] as const) {
      expect(transformSubagentModelReferences(input, catalogue), input).toBe(output);
    }
  });

  test("resolves supported thinking levels while preferring exact or ambiguous colon-suffixed ids", () => {
    const ALL = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];
    const levels = buildSubagentModelCatalogue({
      eligibleModelIds: ["anthropic/claude-opus-5-5", "openai/gpt-4o", "local/m", "local/m:high"],
      models: [
        { provider: "anthropic", id: "claude-opus-5-5", thinkingLevels: ALL },
        { provider: "openai", id: "gpt-4o", thinkingLevels: ["off"] },
        { provider: "local", id: "m", thinkingLevels: ALL },
      ],
      modelRoles: [{ name: "large", model: "anthropic/claude-opus-5-5", thinkingLevel: "high" }],
    });

    expect(
      transformSubagentModelReferences("Use %claude-opus-5-5:max and %large:low: go", levels),
    ).toBe(
      `Use ${levelLink("claude-opus-5-5:max", "anthropic/claude-opus-5-5", "max")} and [%large:low](model-role://large "Subagent model role: role=large, thinking_level=low"): go`,
    );
    expect(transformSubagentModelReferences("%gpt-4o:high %large:ultra", levels)).toBe(
      "%gpt-4o:high %large:ultra",
    );
    expect(transformSubagentModelReferences("%local/m:high %local/m:low", levels)).toBe(
      `${modelLink("local/m:high", "local/m:high")} ${levelLink("local/m:low", "local/m", "low")}`,
    );

    const ambiguous = buildSubagentModelCatalogue({
      eligibleModelIds: ["one/m", "one/m:high", "two/m:high"],
      models: [{ provider: "one", id: "m", thinkingLevels: ALL }],
      modelRoles: [],
    });
    expect(transformSubagentModelReferences("%m:high %m:low", ambiguous)).toBe(
      `%m:high ${levelLink("m:low", "one/m", "low")}`,
    );
  });
});
