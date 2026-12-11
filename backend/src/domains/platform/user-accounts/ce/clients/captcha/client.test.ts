import { beforeEach, describe, expect, test, vi } from "vitest";

import { ExternalSystemError } from "@app/domains/lib/errors";

import { CaptchaClient } from "./client";

const postForm = vi.fn<(url: string, body: Record<string, unknown>) => Promise<{ data: { success: boolean } }>>();

vi.mock("@app/lib/config/request", () => ({
  request: { postForm: (url: string, body: Record<string, unknown>) => postForm(url, body) }
}));

const SECRET = "test-captcha-secret";
const TOKEN = "10000000-aaaa-bbbb-cccc-000000000001";

describe("CaptchaClient", () => {
  beforeEach(() => {
    postForm.mockReset();
  });

  test("should send the token with the secret to hCaptcha", async () => {
    // Setup
    postForm.mockResolvedValue({ data: { success: true } });

    // Action
    const verified = await new CaptchaClient(SECRET).verify(TOKEN);

    // Assert
    expect(verified).toBe(true);
    expect(postForm).toHaveBeenCalledWith("https://api.hcaptcha.com/siteverify", { response: TOKEN, secret: SECRET });
  });

  test("should report a token hCaptcha rejects", async () => {
    // Setup
    postForm.mockResolvedValue({ data: { success: false } });

    // Action
    const verified = await new CaptchaClient(SECRET).verify(TOKEN);

    // Assert
    expect(verified).toBe(false);
  });

  test("should fail closed when hCaptcha is unreachable", async () => {
    // Setup
    postForm.mockRejectedValue(new Error("hcaptcha unreachable"));

    // Action
    const result = new CaptchaClient(SECRET).verify(TOKEN);

    // Assert
    await expect(result).rejects.toBeInstanceOf(ExternalSystemError);
  });
});
