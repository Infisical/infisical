import { SecretKeyEncoding } from "@app/db/schemas";

import { relabelEncryptionKeyEnv } from "../encryption-key-format";
import { resetLegacyKeyMaterial, setLegacyKeyMaterial } from "../legacy-key";
import { crypto } from "./crypto";

vi.mock("@app/lib/logger", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }
}));

describe("crypto.initialize", () => {
  const fipsEnabled = process.env.FIPS_ENABLED;

  afterEach(() => {
    if (fipsEnabled === undefined) delete process.env.FIPS_ENABLED;
    else process.env.FIPS_ENABLED = fipsEnabled;
  });

  test("should not read the stored FIPS setting when FIPS is not enabled", async () => {
    // Setup
    delete process.env.FIPS_ENABLED;
    const readFipsSetting = vi.fn(async () => true);

    // Action
    const enabled = await crypto.initialize(readFipsSetting);

    // Assert
    expect(enabled).toBe(false);
    expect(readFipsSetting).not.toHaveBeenCalled();
  });
});

describe("legacy root encryption key with a base64 256-bit ENCRYPTION_KEY", () => {
  const BASE64_KEY = Buffer.alloc(32, 4).toString("base64");
  const env = { ENCRYPTION_KEY: process.env.ENCRYPTION_KEY, ROOT_ENCRYPTION_KEY: process.env.ROOT_ENCRYPTION_KEY };

  beforeAll(async () => {
    delete process.env.FIPS_ENABLED;
    await crypto.initialize(async () => null);
  });

  afterEach(() => {
    resetLegacyKeyMaterial();
    process.env.ENCRYPTION_KEY = env.ENCRYPTION_KEY;
    process.env.ROOT_ENCRYPTION_KEY = env.ROOT_ENCRYPTION_KEY;
    if (env.ENCRYPTION_KEY === undefined) delete process.env.ENCRYPTION_KEY;
    if (env.ROOT_ENCRYPTION_KEY === undefined) delete process.env.ROOT_ENCRYPTION_KEY;
  });

  test("should encrypt and decrypt through the relabelled key snapshot", () => {
    // Setup
    setLegacyKeyMaterial({
      current: relabelEncryptionKeyEnv({ ENCRYPTION_KEY: BASE64_KEY }, { fipsEnabled: false })
    });
    const symmetric = crypto.encryption().symmetric();

    // Action
    const encrypted = symmetric.encryptWithRootEncryptionKey("legacy value");
    const decrypted = symmetric.decryptWithRootEncryptionKey({ ...encrypted, keyEncoding: encrypted.encoding });

    // Assert
    expect(encrypted.encoding).toBe(SecretKeyEncoding.BASE64);
    expect(decrypted).toBe("legacy value");
  });

  test("should decrypt with the key read straight from the environment when no snapshot is loaded", () => {
    // Setup
    process.env.ENCRYPTION_KEY = BASE64_KEY;
    delete process.env.ROOT_ENCRYPTION_KEY;
    const symmetric = crypto.encryption().symmetric();
    const encrypted = symmetric.encryptWithRootEncryptionKey(
      "legacy value",
      relabelEncryptionKeyEnv({ ENCRYPTION_KEY: BASE64_KEY }, { fipsEnabled: false })
    );

    // Action
    const decrypted = symmetric.decryptWithRootEncryptionKey({ ...encrypted, keyEncoding: encrypted.encoding });

    // Assert
    expect(decrypted).toBe("legacy value");
  });
});
