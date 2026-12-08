import { describe, expect, test } from "vite-plus/test";
import { readBoundedResponseBody } from "../src/web-response.js";

describe("readBoundedResponseBody", () => {
  test("accepts a chunked body at the exact byte limit", async () => {
    let index = 0;
    const chunks = [new TextEncoder().encode("ab"), new TextEncoder().encode("cd")];
    const response = new Response(
      new ReadableStream<Uint8Array>({
        pull(controller) {
          const chunk = chunks[index++];
          if (chunk === undefined) controller.close();
          else controller.enqueue(chunk);
        },
      }),
    );

    const result = await readBoundedResponseBody(response, 4);
    expect(new TextDecoder().decode(result)).toBe("abcd");
  });

  test("cancels a pending stream read when the caller aborts", async () => {
    let cancelled = false;
    const controller = new AbortController();
    const response = new Response(
      new ReadableStream<Uint8Array>({
        cancel() {
          cancelled = true;
        },
      }),
    );

    const reading = readBoundedResponseBody(response, 5, controller.signal);
    controller.abort();

    await expect(reading).rejects.toThrow("Response body read aborted");
    expect(cancelled).toBe(true);
  });
});
