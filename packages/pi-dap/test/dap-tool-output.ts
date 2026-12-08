import { expectToolOutputMatches } from "@ian-pascoe/pi-utils/tool-testing";
import { DapToolOutputSchemas, type DapOperation } from "../src/dap-tool-contract.js";

/**
 * Assert a tool result's `structuredContent` satisfies its operation's declared `outputSchema`.
 * Codemode hands scripts exactly this value, so every executed result, including state-failure
 * and cancelled-wait results, must conform.
 */
export function expectDapToolOutput(
  operation: DapOperation,
  result: { readonly structuredContent?: unknown; readonly isError?: boolean },
): void {
  // `expectToolOutputMatches` lets an error result omit it; DAP's state failures still carry it.
  if (result.structuredContent === undefined)
    throw new Error(`dap_${operation} must return structuredContent`);
  expectToolOutputMatches(
    { name: `dap_${operation}`, outputSchema: DapToolOutputSchemas[operation] },
    result,
  );
}
