import { RuleViolationError } from "@app/domains/lib/errors";

import { FakeCaptchaClient } from "../../testing/fake-captcha-client";
import { CaptchaService, TCaptchaConfig } from "./service";

const SECRET = "test-captcha-secret";
const SITE_KEY = "test-captcha-site-key";
const TOKEN = "10000000-aaaa-bbbb-cccc-000000000001";

const arrange = (config: TCaptchaConfig = { secret: SECRET, siteKey: SITE_KEY }) => {
  const client = new FakeCaptchaClient();
  return { client, service: new CaptchaService(client, config) };
};

describe("CaptchaService.verifyPublicEmailCaptcha", () => {
  // Self-hosted instances mostly never configure captcha, so the gate has to disappear entirely there rather than
  // locking everyone out of signup and password reset.
  test.each([undefined, ""])("should be inert when no secret is configured (%s)", async (secret) => {
    // Setup
    const { client, service } = arrange({ secret, siteKey: SITE_KEY });

    // Action
    await service.verifyPublicEmailCaptcha(undefined);

    // Assert
    expect(client.verified).toEqual([]);
  });

  test.each([undefined, ""])("should be inert when no site key is configured (%s)", async (siteKey) => {
    // Setup
    const { client, service } = arrange({ secret: SECRET, siteKey });

    // Action
    await service.verifyPublicEmailCaptcha(undefined);

    // Assert
    expect(client.verified).toEqual([]);
  });

  test("should demand a token on every attempt once captcha is configured", async () => {
    // Setup
    const { client, service } = arrange();

    // Action
    const result = service.verifyPublicEmailCaptcha(undefined);

    // Assert
    await expect(result).rejects.toBeInstanceOf(RuleViolationError);
    await expect(result).rejects.toMatchObject({ name: "Captcha Required" });
    expect(client.verified).toEqual([]);
  });

  test("should reject a token the provider does not accept", async () => {
    // Setup
    const { service } = arrange();

    // Action
    const result = service.verifyPublicEmailCaptcha("forged-token");

    // Assert
    await expect(result).rejects.toMatchObject({ name: "Invalid Captcha" });
  });

  test("should accept a token the provider verifies", async () => {
    // Setup
    const { client, service } = arrange();
    client.accepted.add(TOKEN);

    // Action
    await service.verifyPublicEmailCaptcha(TOKEN);

    // Assert
    expect(client.verified).toEqual([TOKEN]);
  });

  test("should not admit the request when the provider call throws", async () => {
    // Setup
    const { client, service } = arrange();
    client.failWith = new Error("hcaptcha unreachable");

    // Action
    const result = service.verifyPublicEmailCaptcha(TOKEN);

    // Assert
    await expect(result).rejects.toThrow("hcaptcha unreachable");
  });
});

describe("CaptchaService.verifyLoginCaptcha", () => {
  test("should not ask until ten consecutive attempts have failed", async () => {
    // Setup
    const { client, service } = arrange();

    // Action
    await service.verifyLoginCaptcha(9, undefined);

    // Assert
    expect(client.verified).toEqual([]);
  });

  test("should not ask when the instance has no captcha secret", async () => {
    // Setup
    const { service } = arrange({});

    // Action
    const result = service.verifyLoginCaptcha(25, undefined);

    // Assert
    await expect(result).resolves.toBeUndefined();
  });

  test("should demand a token after ten failures", async () => {
    // Setup
    const { service } = arrange();

    // Action
    const result = service.verifyLoginCaptcha(10, undefined);

    // Assert
    await expect(result).rejects.toMatchObject({
      name: "Captcha Required",
      message: "Accomplish the required captcha by logging in via Web"
    });
  });

  test("should verify the token after ten failures", async () => {
    // Setup
    const { client, service } = arrange();
    client.accepted.add(TOKEN);

    // Action
    await service.verifyLoginCaptcha(10, TOKEN);

    // Assert
    expect(client.verified).toEqual([TOKEN]);
  });

  test("should reject a token the provider does not accept", async () => {
    // Setup
    const { service } = arrange();

    // Action
    const result = service.verifyLoginCaptcha(10, "forged-token");

    // Assert
    await expect(result).rejects.toMatchObject({ name: "Invalid Captcha" });
  });
});
