import { describe, expect, test } from "vitest";
import { z } from "zod";

import { checkSmtpOAuthEnv, smtpOAuthEnvSchema } from "./env";

const parse = (env: Record<string, string | undefined>) =>
  smtpOAuthEnvSchema
    .extend({ SMTP_USERNAME: z.string().optional(), SMTP_PASSWORD: z.string().optional() })
    .superRefine(checkSmtpOAuthEnv)
    .safeParse(env);

const messages = (result: ReturnType<typeof parse>) =>
  result.success ? [] : result.error.issues.map((issue) => issue.message);

const clientCredentials = {
  SMTP_USERNAME: "mailer@example.com",
  SMTP_OAUTH_TOKEN_URL: "https://login.microsoftonline.com/tenant-1/oauth2/v2.0/token",
  SMTP_OAUTH_CLIENT_ID: "client-1",
  SMTP_OAUTH_CLIENT_SECRET: "s3cret",
  SMTP_OAUTH_SCOPE: "https://outlook.office365.com/.default"
};

describe("SMTP OAuth env", () => {
  test("password auth alone is untouched", () => {
    expect(parse({ SMTP_USERNAME: "mailer@example.com", SMTP_PASSWORD: "pw" }).success).toBe(true);
    expect(parse({}).success).toBe(true);
  });

  test("client credentials and refresh token setups are complete", () => {
    expect(parse(clientCredentials).success).toBe(true);
    expect(
      parse({ ...clientCredentials, SMTP_OAUTH_CLIENT_SECRET: undefined, SMTP_OAUTH_REFRESH_TOKEN: "rt-1" }).success
    ).toBe(true);
  });

  test.each([
    [
      { ...clientCredentials, SMTP_OAUTH_TOKEN_URL: undefined },
      "SMTP_OAUTH_TOKEN_URL must be set to use OAuth for SMTP."
    ],
    [
      { ...clientCredentials, SMTP_OAUTH_CLIENT_ID: undefined },
      "SMTP_OAUTH_CLIENT_ID must be set to use OAuth for SMTP."
    ],
    [{ ...clientCredentials, SMTP_USERNAME: undefined }, "SMTP_USERNAME must be set to use OAuth for SMTP."],
    [
      { ...clientCredentials, SMTP_OAUTH_CLIENT_SECRET: undefined },
      "SMTP_OAUTH_CLIENT_SECRET must be set when SMTP_OAUTH_REFRESH_TOKEN is not, because the client credentials grant requires it."
    ],
    [
      { ...clientCredentials, SMTP_PASSWORD: "pw" },
      "SMTP_PASSWORD must not be set together with the SMTP_OAUTH_* variables. Remove one."
    ],
    [{ ...clientCredentials, SMTP_OAUTH_TOKEN_URL: "http://login.example.com/token" }, "Must be an https:// URL"]
  ])("a broken setup stops startup: %#", (env, message) => {
    expect(messages(parse(env))).toContain(message);
  });
});
