import { describe, expect, it } from "vitest";

import { parseDotEnv } from "@app/components/utilities/parseSecrets";
import { SecretType } from "@app/hooks/api/types";

import { formatSecretEnvFile } from "./download";

describe("formatSecretEnvFile", () => {
  it("formats JSON values without escaping quotes or backslashes so dotenv round-trips them", () => {
    const jsonSecret =
      '{"type":"service_account","private_key":"-----BEGIN KEY-----\\nABC\\n-----END KEY-----\\n"}';

    const formatted = formatSecretEnvFile(
      [{ secretKey: "CREDS_JSON", secretValue: jsonSecret }],
      []
    );

    expect(formatted).toBe(`CREDS_JSON='${jsonSecret}'\n`);

    const parsed = parseDotEnv(formatted);
    expect(parsed.CREDS_JSON.value).toBe(jsonSecret);
    expect(JSON.parse(parsed.CREDS_JSON.value)).toEqual({
      type: "service_account",
      private_key: "-----BEGIN KEY-----\nABC\n-----END KEY-----\n"
    });
  });

  it("does not double-escape values that already contain backslashes or escaped quotes", () => {
    const rawValue = String.raw`{\"foo\":\"bar\nbaz\"}`;

    const formatted = formatSecretEnvFile([{ secretKey: "ESCAPED", secretValue: rawValue }], []);

    expect(formatted).toBe(`ESCAPED='${rawValue}'\n`);
    expect(parseDotEnv(formatted).ESCAPED.value).toBe(rawValue);
  });

  it("handles values containing single quotes and both single and double quotes", () => {
    const singleQuoteVal = "it's a secret";
    const mixedQuotesVal = '{"msg":"it\'s fine"}';

    const formatted = formatSecretEnvFile(
      [
        { secretKey: "MIXED", secretValue: mixedQuotesVal },
        { secretKey: "SINGLE", secretValue: singleQuoteVal }
      ],
      []
    );

    const parsed = parseDotEnv(formatted);
    expect(parsed.SINGLE.value).toBe(singleQuoteVal);
    expect(parsed.MIXED.value).toBe(mixedQuotesVal);
  });

  it("sorts keys, preserves comments, and applies personal overrides over shared and imported secrets", () => {
    const formatted = formatSecretEnvFile(
      [
        { secretKey: "B_KEY", secretValue: "shared-b", secretComment: "line 1\nline 2" },
        { secretKey: "B_KEY", secretValue: "personal-b", type: SecretType.Personal }
      ],
      [{ secrets: [{ secretKey: "A_KEY", secretValue: "imported-a" }] }]
    );

    expect(formatted).toBe("A_KEY='imported-a'\n# line 1\n# line 2\nB_KEY='personal-b'\n");
  });
});
