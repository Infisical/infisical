import { describe, expect, test, vi } from "vitest";

import { PRIVATE_ADDRESS_REFUSED_MESSAGE, safeRequest } from "@app/lib/validator";

import { WebhookClient } from "./client";

vi.mock("@app/lib/validator", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@app/lib/validator")>()),
  safeRequest: { post: vi.fn(async () => ({ status: 200, data: {} })) }
}));

const post = vi.mocked(safeRequest.post);

const request = { url: "https://example.com/hook", headers: { "Content-Type": "application/json" }, body: '{"a":1}' };

describe("WebhookClient.post", () => {
  test("should send the body as given, so the signature covers the bytes sent", async () => {
    // Setup
    post.mockClear();

    // Action
    const result = await new WebhookClient(false, false, false).post(request);

    // Assert
    expect(result).toEqual({ success: true });
    expect(post.mock.calls[0][0]).toBe("https://example.com/hook");
    expect(post.mock.calls[0][1]).toBe('{"a":1}');
    expect(post.mock.calls[0][2]).toMatchObject({ timeout: 7000, allowPrivateIps: false });
  });

  test("should pass ALERT_WEBHOOK_ALLOW_INTERNAL_IP to the request", async () => {
    // Setup
    post.mockClear();

    // Action
    await new WebhookClient(false, true, false).post(request);

    // Assert
    expect(post.mock.calls[0][2]).toMatchObject({ allowPrivateIps: true });
  });

  test("should name ALERT_WEBHOOK_ALLOW_INTERNAL_IP when a private address is refused on self-hosted", async () => {
    // Setup
    post.mockRejectedValueOnce(new Error(PRIVATE_ADDRESS_REFUSED_MESSAGE));

    // Action
    const result = await new WebhookClient(false, false, false).post(request);

    // Assert
    expect(result).toEqual({
      success: false,
      error: expect.stringMatching(
        /^Webhook URL points to a private or local address.*'ALERT_WEBHOOK_ALLOW_INTERNAL_IP'/
      ) as unknown
    });
  });

  test("should not mention environment variables for a refused private address on cloud", async () => {
    // Setup
    post.mockRejectedValueOnce(new Error(PRIVATE_ADDRESS_REFUSED_MESSAGE));

    // Action
    const result = await new WebhookClient(false, false, true).post(request);

    // Assert
    expect(result).toEqual({
      success: false,
      error: "Webhook URL points to a private or local address, which is not allowed."
    });
  });

  test("should report a failed request with its message", async () => {
    // Setup
    post.mockRejectedValueOnce(new Error("Request failed with status code 500"));

    // Action
    const result = await new WebhookClient(false, false, false).post(request);

    // Assert
    expect(result).toEqual({ success: false, error: "Request failed with status code 500" });
  });

  test("should refuse http:// unless ALERT_WEBHOOK_ALLOW_HTTP is on", async () => {
    // Setup
    post.mockClear();
    const httpRequest = { ...request, url: "http://example.com/hook" };

    // Action
    const refused = await new WebhookClient(false, false, true).post(httpRequest);
    const allowed = await new WebhookClient(true, false, true).post(httpRequest);

    // Assert
    expect(refused).toEqual({ success: false, error: "Webhook URL must use HTTPS." });
    expect(allowed).toEqual({ success: true });
    expect(post).toHaveBeenCalledTimes(1);
  });
});
