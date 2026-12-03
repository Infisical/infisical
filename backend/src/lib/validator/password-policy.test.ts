import { describe, expect, test } from "vitest";

import {
  doesPasswordMeetRequirement,
  PASSWORD_POLICY,
  PasswordPolicyConfigSchema,
  PasswordPolicySchema,
  PKCS12_ASCII_REQUIREMENT,
  PKCS12_PASSWORD_POLICY,
  Pkcs12PasswordSchema
} from "./password-policy";

describe("PasswordPolicySchema", () => {
  const validPassword = ["Horse", "Battery", 7].join("-");

  test("accepts a strong password", () => {
    expect(PasswordPolicySchema.safeParse(validPassword).success).toBe(true);
  });

  test.each([
    "Short-7",
    validPassword.slice(0, -2),
    "a".repeat(101),
    "12345678901234!",
    "abcdefghijklmn",
    "Password!!!!7",
    "Strong😀😀😀😀7",
    "Password\\escape7"
  ])("rejects a password outside the policy: %s", (password) => {
    expect(PasswordPolicySchema.safeParse(password).success).toBe(false);
  });

  test.each(["plan.organize7Beta", "user7@example.com", "https://example.com/Secure7", "123-45-6789Strong"])(
    "allows a strong password regardless of email-, URL-, or identifier-like content: %s",
    (password) => {
      expect(PasswordPolicySchema.safeParse(password).success).toBe(true);
    }
  );

  test("does not trim passwords", () => {
    const password = ` ${validPassword} `;
    const result = PasswordPolicySchema.parse(password);

    expect(result).toBe(password);
  });

  test("allows up to three repeated Unicode characters", () => {
    expect(PasswordPolicySchema.safeParse("StrongPassword😀😀😀7").success).toBe(true);
  });

  test("counts astral Unicode characters as single password characters", () => {
    const fewerThanFourteenCodePoints = "😀😃😄😁😆😅1a";
    const fewerThanOneHundredCodePoints = `${"😀😃".repeat(24)}😀Aa7`;

    expect(Array.from(fewerThanFourteenCodePoints)).toHaveLength(8);
    expect(fewerThanFourteenCodePoints).toHaveLength(14);
    expect(PasswordPolicySchema.safeParse(fewerThanFourteenCodePoints).success).toBe(false);

    expect(Array.from(fewerThanOneHundredCodePoints)).toHaveLength(52);
    expect(fewerThanOneHundredCodePoints.length).toBeGreaterThan(100);
    expect(PasswordPolicySchema.safeParse(fewerThanOneHundredCodePoints).success).toBe(true);
  });

  test("exports Unicode-aware length requirements", () => {
    expect(PASSWORD_POLICY.requirements[0].flags).toBe("u");
    expect(PASSWORD_POLICY.requirements[1].flags).toBe("u");
  });

  test("preserves the public validation error copy", () => {
    const result = PasswordPolicySchema.safeParse("Short-7");

    expect(result.success).toBe(false);
    if (result.success) throw new Error("Expected password validation to fail");
    expect(result.error.issues[0]?.message).toBe("Password must contain at least 14 characters");
  });

  test.each([validPassword, "Short-7", "密码安全-7", "Password!!!!7"])(
    "keeps the exported policy contract aligned with server validation: %s",
    (password) => {
      const meetsExportedPolicy = PASSWORD_POLICY.requirements.every((requirement) =>
        doesPasswordMeetRequirement(password, requirement)
      );

      expect(PasswordPolicySchema.safeParse(password).success).toBe(meetsExportedPolicy);
    }
  );

  test("exports a serializable policy contract", () => {
    const serializedPolicy: unknown = JSON.parse(JSON.stringify(PASSWORD_POLICY));

    expect(PasswordPolicyConfigSchema.parse(serializedPolicy)).toEqual(PASSWORD_POLICY);
  });
});

describe("Pkcs12PasswordSchema", () => {
  test.each(["Horse-Battery-7", "Keystore#Pass9x"])("accepts a strong password: %s", (password) => {
    expect(Pkcs12PasswordSchema.safeParse(password).success).toBe(true);
  });

  test.each([
    ["too short", "Short-7"],
    ["no number", "Horse-Battery-Staple"],
    ["no special character", "HorseBattery7Staple"],
    ["no letter", "1234567890123!"],
    ["whitespace is not a special character", "Horse Battery 7"],
    ["repeated characters", "Horse-Batttttery-7"],
    ["non-ASCII letters", "P\u00e4ssw\u00f6rd-1234"],
    ["a euro sign", "Password-\u20ac-1234"],
    ["an emoji", "Password-\u{1F511}-123"],
    ["CJK characters", "\u5bc6\u7801\u5b89\u5168\u5bc6\u7801\u5b89\u5168\u5bc6\u7801\u5b89\u5168-7"]
  ])("rejects a password with %s", (_, password) => {
    expect(Pkcs12PasswordSchema.safeParse(password).success).toBe(false);
  });

  test("refuses non-ASCII with the PKCS#12 message", () => {
    const result = Pkcs12PasswordSchema.safeParse("P\u00e4ssw\u00f6rd-12345!");
    expect(result.error?.issues.map((issue) => issue.message)).toEqual([PKCS12_ASCII_REQUIREMENT.validationMessage]);
  });

  test("is stricter than the user password policy", () => {
    expect(PasswordPolicySchema.safeParse("HorseBattery7Staple").success).toBe(true);
    expect(Pkcs12PasswordSchema.safeParse("HorseBattery7Staple").success).toBe(false);
  });

  test("exports a serializable policy contract", () => {
    const serializedPolicy: unknown = JSON.parse(JSON.stringify(PKCS12_PASSWORD_POLICY));

    expect(PasswordPolicyConfigSchema.parse(serializedPolicy)).toEqual(PKCS12_PASSWORD_POLICY);
  });
});
