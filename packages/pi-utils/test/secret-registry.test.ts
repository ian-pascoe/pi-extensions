import { expect, test } from "vite-plus/test";
import {
  heldSecretNames,
  holdRefreshableSecret,
  holdSecret,
  redactionGeneration,
  redactSecrets,
  refreshSecret,
  resolveSecret,
  revokeSecret,
  secretReference,
} from "../src/secret-registry.js";

const owner = { description: "test" };

test("redacts nested values immutably, prefers longest match, and preserves unchanged references", () => {
  holdSecret("REGISTRY_SHORT", "hunter2", owner);
  holdSecret("REGISTRY_LONG", "hunter2-extended", owner);
  holdSecret("REGISTRY_WORD", "secret", owner);

  const output = {
    text: "hunter2-extended then hunter2 then secret",
    nested: ["hunter2", "clean"],
  };
  expect(redactSecrets(output)).toEqual({
    text: "{{secret:REGISTRY_LONG}} then {{secret:REGISTRY_SHORT}} then {{secret:REGISTRY_WORD}}",
    nested: ["{{secret:REGISTRY_SHORT}}", "clean"],
  });
  expect(output.nested[0]).toBe("hunter2");

  const clean = { text: "nothing sensitive" };
  expect(redactSecrets(clean)).toBe(clean);
  revokeSecret("REGISTRY_WORD", owner);
});

test("redacts common encodings and base64 alignments, while short values only match literally", () => {
  const value = 'p@ss "word"/9f3k';
  holdSecret("REGISTRY_ENCODED", value, owner);
  const reference = secretReference("REGISTRY_ENCODED");
  const basic = Buffer.from(`user:${value}`).toString("base64");
  const encodings = [
    JSON.stringify({ password: value }),
    `https://example.test/?pw=${encodeURIComponent(value)}`,
    Buffer.from(value).toString("hex"),
    Buffer.from(value).toString("base64"),
    Buffer.from(value).toString("base64url"),
    `Authorization: Basic ${basic}`,
    Buffer.from(`ab:${value}!`).toString("base64"),
  ];
  for (const text of encodings) {
    const [before, after, ...rest] = redactSecrets(text).split(reference);
    expect(rest, text).toEqual([]);
    expect(after, text).toBeDefined();
    expect(`${before ?? ""}${after ?? ""}`.length, text).toBeLessThanOrEqual(
      text.length - value.length,
    );
  }

  holdSecret("REGISTRY_TINY", "t1ny-pw", owner);
  const hex = Buffer.from("t1ny-pw").toString("hex");
  expect(redactSecrets(`t1ny-pw ${hex}`)).toBe(`${secretReference("REGISTRY_TINY")} ${hex}`);
});

test("enforces owner-only revocation and keeps redacting revoked, expired, and rotated values", () => {
  holdSecret("REGISTRY_LIFECYCLE", "first-value-1234", owner);
  holdSecret("REGISTRY_LIFECYCLE", "second-value-5678", owner);
  revokeSecret("REGISTRY_LIFECYCLE", { description: "other" });
  expect(resolveSecret("REGISTRY_LIFECYCLE")).toBe("second-value-5678");

  revokeSecret("REGISTRY_LIFECYCLE", owner);
  expect(resolveSecret("REGISTRY_LIFECYCLE")).toBeUndefined();
  expect(heldSecretNames()).not.toContain("REGISTRY_LIFECYCLE");

  holdSecret("REGISTRY_LAPSED", "lapsed-value-3141", owner, Date.now() - 1);
  expect(resolveSecret("REGISTRY_LAPSED")).toBeUndefined();
  expect(redactSecrets("first-value-1234 second-value-5678 lapsed-value-3141")).toBe(
    "{{secret:REGISTRY_LIFECYCLE}} {{secret:REGISTRY_LIFECYCLE}} {{secret:REGISTRY_LAPSED}}",
  );
});

test("redaction generation excludes secrets held after that generation", () => {
  holdSecret("REGISTRY_EARLIER", "earlier-value-2468", owner);
  const generation = redactionGeneration();
  holdSecret("REGISTRY_LATER", "later-value-1357", owner);
  holdSecret("REGISTRY_EARLIER_AGAIN", "earlier-value-2468", owner);
  expect(redactionGeneration()).toBe(generation + 1);

  const text = "earlier-value-2468 later-value-1357";
  expect(redactSecrets(text, generation)).toBe(
    "{{secret:REGISTRY_EARLIER_AGAIN}} later-value-1357",
  );
  expect(redactSecrets(text, 0)).toBe(text);
});

test("every copy of pi-utils in the process shares one registry", async () => {
  const copy: typeof import("../src/secret-registry.js") = await import(
    // @ts-expect-error -- the query string makes Vite load a separate module instance.
    "../src/secret-registry.ts?second-copy"
  );
  expect(copy.holdSecret).not.toBe(holdSecret);
  copy.holdSecret("REGISTRY_SHARED", "shared-value-5150", owner);
  expect(resolveSecret("REGISTRY_SHARED")).toBe("shared-value-5150");
  expect(redactSecrets("shared-value-5150")).toBe("{{secret:REGISTRY_SHARED}}");
});

test("refreshable secrets redact all read values, survive failed refresh, and stop after revoke", async () => {
  let step = 0;
  holdRefreshableSecret("REGISTRY_OTP", owner, {
    refresh: async () => {
      step += 1;
      if (step === 2) throw new Error("1Password is locked");
      return `otp-code-${step}11111`;
    },
  });
  expect(resolveSecret("REGISTRY_OTP")).toBeUndefined();
  expect(await refreshSecret("REGISTRY_OTP")).toBe("otp-code-111111");
  await expect(refreshSecret("REGISTRY_OTP")).rejects.toThrow("1Password is locked");
  expect(resolveSecret("REGISTRY_OTP")).toBe("otp-code-111111");
  expect(await refreshSecret("REGISTRY_OTP")).toBe("otp-code-311111");
  expect(redactSecrets("otp-code-111111 otp-code-311111")).toBe(
    "{{secret:REGISTRY_OTP}} {{secret:REGISTRY_OTP}}",
  );
  revokeSecret("REGISTRY_OTP", owner);
  expect(await refreshSecret("REGISTRY_OTP")).toBeUndefined();
});
