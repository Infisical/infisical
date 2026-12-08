import { isBase64EncryptionKey, relabelEncryptionKeyEnv } from "./encryption-key-format";

const BASE64_KEY = Buffer.alloc(32, 9).toString("base64");
const HEX_KEY = "0123456789abcdef0123456789abcdef";

describe("isBase64EncryptionKey", () => {
  test("should accept a padded base64 value that decodes to 32 bytes", () => {
    // Setup
    const value = BASE64_KEY;

    // Action
    const result = isBase64EncryptionKey(value);

    // Assert
    expect(value).toHaveLength(44);
    expect(result).toBe(true);
  });

  test("should refuse a 32 character key, an unpadded or base64url value, a wrong size and a missing value", () => {
    // Setup
    const unpadded = BASE64_KEY.replace(/=$/, "");
    const urlSafe = Buffer.alloc(32, 251).toString("base64url");
    const wrongSize = Buffer.alloc(16).toString("base64");

    // Action
    const results = [HEX_KEY, unpadded, urlSafe, wrongSize, undefined, ""].map(isBase64EncryptionKey);

    // Assert
    expect(results).toEqual([false, false, false, false, false, false]);
  });
});

describe("relabelEncryptionKeyEnv", () => {
  test("should move a base64 256-bit ENCRYPTION_KEY to ROOT_ENCRYPTION_KEY outside FIPS", () => {
    // Setup
    const env = { ENCRYPTION_KEY: BASE64_KEY, ROOT_ENCRYPTION_KEY: undefined, SITE_URL: "https://example.com" };

    // Action
    const result = relabelEncryptionKeyEnv(env, { fipsEnabled: false });

    // Assert
    expect(result).toEqual({ ROOT_ENCRYPTION_KEY: BASE64_KEY, SITE_URL: "https://example.com" });
    expect(env.ENCRYPTION_KEY).toBe(BASE64_KEY);
  });

  test("should leave a 32 character ENCRYPTION_KEY where it is outside FIPS", () => {
    // Setup
    const env = { ENCRYPTION_KEY: HEX_KEY, ROOT_ENCRYPTION_KEY: BASE64_KEY };

    // Action
    const result = relabelEncryptionKeyEnv(env, { fipsEnabled: false });

    // Assert
    expect(result).toBe(env);
  });

  test("should always move ENCRYPTION_KEY to ROOT_ENCRYPTION_KEY under FIPS", () => {
    // Setup
    const envs = [{ ENCRYPTION_KEY: BASE64_KEY }, { ENCRYPTION_KEY: HEX_KEY }, { ROOT_ENCRYPTION_KEY: BASE64_KEY }];

    // Action
    const results = envs.map((env) => relabelEncryptionKeyEnv(env, { fipsEnabled: true }));

    // Assert
    expect(results).toEqual([
      { ROOT_ENCRYPTION_KEY: BASE64_KEY },
      { ROOT_ENCRYPTION_KEY: HEX_KEY },
      { ROOT_ENCRYPTION_KEY: undefined }
    ]);
  });
});
