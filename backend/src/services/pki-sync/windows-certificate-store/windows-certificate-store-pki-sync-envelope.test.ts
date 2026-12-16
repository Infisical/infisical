import nodeCrypto from "node:crypto";

import { describe, expect, test } from "vitest";

import {
  createWindowsStorePfxPassword,
  sealedPfxPlaceholder,
  sealPfxForWindowsStore
} from "./windows-certificate-store-pki-sync-envelope";

const publicKeyOf = (keys: { publicKey: nodeCrypto.KeyObject; privateKey: nodeCrypto.KeyObject }) => {
  const jwk = keys.publicKey.export({ format: "jwk" });
  return {
    modulus: Buffer.from(jwk.n as string, "base64url").toString("base64"),
    exponent: Buffer.from(jwk.e as string, "base64url").toString("base64")
  };
};

// The install script's steps, with the parameters .NET uses: RSACng.Decrypt with RSAEncryptionPadding.OaepSHA256
// (MGF1 with SHA-256, no label), HMACSHA256, and Aes.Create() (CBC, PKCS#7 padding).
const openAsWindowsDoes = (privateKey: nodeCrypto.KeyObject, sealed: { key: string; data: string; mac: string }) => {
  const keys = nodeCrypto.privateDecrypt(
    { key: privateKey, padding: nodeCrypto.constants.RSA_PKCS1_OAEP_PADDING, oaepHash: "sha256" },
    Buffer.from(sealed.key, "base64")
  );
  const data = Buffer.from(sealed.data, "base64");
  const mac = nodeCrypto.createHmac("sha256", keys.subarray(32, 64)).update(data).digest("base64");
  if (mac !== sealed.mac) throw new Error("MAC check failed");
  const decipher = nodeCrypto.createDecipheriv("aes-256-cbc", keys.subarray(0, 32), data.subarray(0, 16));
  return {
    pfx: Buffer.concat([decipher.update(data.subarray(16)), decipher.final()]),
    password: keys.subarray(64).toString("base64")
  };
};

describe("Windows Server Certificate Store sealed .pfx", () => {
  const server = nodeCrypto.generateKeyPairSync("rsa", { modulusLength: 3072 });

  test("opens with the server's private key to the same .pfx and password", () => {
    const pfx = nodeCrypto.randomBytes(3000);
    const password = createWindowsStorePfxPassword();
    const sealed = sealPfxForWindowsStore({ publicKey: publicKeyOf(server), pfx, password: password.bytes });

    const opened = openAsWindowsDoes(server.privateKey, sealed);
    expect(opened.pfx.equals(pfx)).toBe(true);
    expect(opened.password).toBe(password.text);
    expect(password.text).toHaveLength(32);
    expect(Buffer.from(sealed.data, "base64").subarray(16).includes(pfx.subarray(0, 32))).toBe(false);
  });

  test("seals each .pfx with new keys and a new IV", () => {
    const pfx = Buffer.alloc(100);
    const password = createWindowsStorePfxPassword();
    const first = sealPfxForWindowsStore({ publicKey: publicKeyOf(server), pfx, password: password.bytes });
    const second = sealPfxForWindowsStore({ publicKey: publicKeyOf(server), pfx, password: password.bytes });
    expect(first.data).not.toBe(second.data);
    expect(first.key).not.toBe(second.key);
    expect(first.data.slice(0, 22)).not.toBe(second.data.slice(0, 22));
  });

  test("fails the MAC check when the ciphertext, the IV or the MAC changes", () => {
    const sealed = sealPfxForWindowsStore({
      publicKey: publicKeyOf(server),
      pfx: nodeCrypto.randomBytes(500),
      password: createWindowsStorePfxPassword().bytes
    });
    const flipped = (base64: string, index: number) => {
      const bytes = Buffer.from(base64, "base64");
      bytes[index] = (bytes[index] + 1) % 256;
      return bytes.toString("base64");
    };
    expect(() => openAsWindowsDoes(server.privateKey, { ...sealed, data: flipped(sealed.data, 0) })).toThrow(
      "MAC check failed"
    );
    expect(() => openAsWindowsDoes(server.privateKey, { ...sealed, data: flipped(sealed.data, 40) })).toThrow(
      "MAC check failed"
    );
    expect(() => openAsWindowsDoes(server.privateKey, { ...sealed, mac: flipped(sealed.mac, 3) })).toThrow(
      "MAC check failed"
    );
  });

  test("only the server's key opens it", () => {
    const other = nodeCrypto.generateKeyPairSync("rsa", { modulusLength: 3072 });
    const sealed = sealPfxForWindowsStore({
      publicKey: publicKeyOf(server),
      pfx: Buffer.alloc(10),
      password: createWindowsStorePfxPassword().bytes
    });
    expect(() => openAsWindowsDoes(other.privateKey, sealed)).toThrow();
  });

  test("refuses a key of another size, or one that isn't an RSA key", () => {
    const small = nodeCrypto.generateKeyPairSync("rsa", { modulusLength: 2048 });
    const seal = (publicKey: { modulus: string; exponent: string }) =>
      sealPfxForWindowsStore({ publicKey, pfx: Buffer.alloc(10), password: Buffer.alloc(24) });
    expect(() => seal(publicKeyOf(small))).toThrow("expected a 3072-bit RSA key");
    expect(() => seal({ modulus: "", exponent: "AQAB" })).toThrow("expected a 3072-bit RSA key");
    expect(() => seal({ modulus: "not base64!", exponent: "" })).toThrow("expected a 3072-bit RSA key");
  });

  test("the placeholder is exactly as long as a sealed .pfx of each size", () => {
    [0, 1, 15, 16, 17, 2634, 4298, 5095, 8000].forEach((size) => {
      const sealed = sealPfxForWindowsStore({
        publicKey: publicKeyOf(server),
        pfx: Buffer.alloc(size),
        password: Buffer.alloc(24)
      });
      const placeholder = sealedPfxPlaceholder(size);
      expect([placeholder.key.length, placeholder.data.length, placeholder.mac.length]).toEqual([
        sealed.key.length,
        sealed.data.length,
        sealed.mac.length
      ]);
    });
  });
});
