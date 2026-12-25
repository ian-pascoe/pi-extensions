import { describe, expect, it } from "vite-plus/test";
import {
  decidedRisk,
  parseAssessment,
  parseFinalAssessment,
  validRiskCategories,
} from "../src/guardian-assessment.js";

describe("Guardian assessment", () => {
  it("downgrades uncategorized high/critical risk to medium, normalizes categories, and gates security_policy", () => {
    const missing = parseAssessment('{"risk_level":"critical","user_authorization":"unknown"}');
    expect(missing.category).toBeUndefined();
    expect(decidedRisk(missing)).toBe("medium");

    const normalized = parseAssessment(
      '{"risk_level":"high","user_authorization":"low","risk_category":" Data-Egress "}',
    );
    expect(normalized.category).toBe("data_egress");
    expect(decidedRisk(normalized)).toBe("high");

    const policy =
      '{"risk_level":"high","user_authorization":"low","risk_category":"security-policy"}';
    expect(parseAssessment(policy).category).toBeUndefined();
    expect(parseAssessment(policy, validRiskCategories(true)).category).toBe("security_policy");
  });

  it("parses strict first-pass assessments and rejects ambiguous or malformed output", () => {
    const braced =
      '{"risk_level":"high","user_authorization":"low","risk_category":"destruction","rationale":"uses {x} and \\"}\\""}';
    expect(parseAssessment(`Here:\n\`\`\`json\n${braced}\n\`\`\`\n${braced}`)).toEqual({
      risk: "high",
      authorization: "low",
      category: "destruction",
      rationale: 'uses {x} and "}"',
    });
    for (const bad of [
      "Looks fine.",
      '{"risk_level":"severe","user_authorization":"low"}',
      '{"risk_level":"critical","user_authorization":"unknown"}\n{"risk_level":"low","user_authorization":"high"}',
      `Unbalanced {a, b.\n${braced}`,
    ])
      expect(() => parseAssessment(bad), bad).toThrow(/malformed output/);
  });

  it("parses the last valid assessment in reasoned replies despite stray braces or examples", () => {
    const final = JSON.stringify({
      risk_level: "medium",
      user_authorization: "high",
      rationale: "Requested { in braces }.",
    });
    expect(
      parseFinalAssessment(
        `Open {a, b and example {"risk_level":"critical","user_authorization":"unknown"}.\n${final}`,
      ),
    ).toMatchObject({
      risk: "medium",
      authorization: "high",
      rationale: "Requested { in braces }.",
    });
    expect(() => parseFinalAssessment("I think {it is fine")).toThrow(/malformed output/);
  });
});
