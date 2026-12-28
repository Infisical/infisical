import { crypto } from "@app/lib/crypto/cryptography";

import { PkiSyncError } from "../pki-sync-errors";

// The size of the RSA key the server's key command creates (buildStoreKeyScript). The sealed .pfx stays in any
// PowerShell log the server keeps, for as long as it keeps it, so the key is sized for that and not for the seconds
// it exists.
export const WINDOWS_STORE_KEY_BITS = 3072;

const AES_KEY_BYTES = 32;
const MAC_KEY_BYTES = 32;
const IV_BYTES = 16;
const PASSWORD_BYTES = 24;

// What the install command carries instead of the .pfx, all base64. key: the AES-256 key, the HMAC-SHA256 key and the
// .pfx password's bytes, in that order, wrapped with RSA-OAEP (SHA-256) for the server's key. data: the IV, then the
// .pfx encrypted with AES-256-CBC (PKCS#7 padding). mac: HMAC-SHA256 over data. The install command (INSTALL_STEPS)
// checks the MAC before it decrypts.
export type TSealedPfx = { key: string; data: string; mac: string };

// The public key the key command reports, as .NET's RSAParameters give it: base64 big-endian unsigned integers.
export type TWindowsStorePublicKey = { modulus: string; exponent: string };

// The .pfx password is base64 of these bytes, which is how the server rebuilds it from the wrapped key.
export const createWindowsStorePfxPassword = () => {
  const bytes = crypto.randomBytes(PASSWORD_BYTES);
  return { bytes, text: bytes.toString("base64") };
};

const toBase64Url = (base64: string) => Buffer.from(base64, "base64").toString("base64url");

const readPublicKey = ({ modulus, exponent }: TWindowsStorePublicKey) => {
  let key;
  try {
    key = crypto.nativeCrypto.createPublicKey({
      key: { kty: "RSA", n: toBase64Url(modulus), e: toBase64Url(exponent) },
      format: "jwk"
    });
  } catch {
    key = undefined;
  }
  if (key?.asymmetricKeyType !== "rsa" || key.asymmetricKeyDetails?.modulusLength !== WINDOWS_STORE_KEY_BITS) {
    throw new PkiSyncError({
      message: `The server returned a key Infisical can't seal the certificate file for (expected a ${WINDOWS_STORE_KEY_BITS}-bit RSA key). Sync again.`
    });
  }
  return key;
};

export const sealPfxForWindowsStore = ({
  publicKey,
  pfx,
  password
}: {
  publicKey: TWindowsStorePublicKey;
  pfx: Buffer;
  password: Buffer;
}): TSealedPfx => {
  const wrappingKey = readPublicKey(publicKey);
  const aesKey = crypto.randomBytes(AES_KEY_BYTES);
  const macKey = crypto.randomBytes(MAC_KEY_BYTES);
  const iv = crypto.randomBytes(IV_BYTES);
  const cipher = crypto.nativeCrypto.createCipheriv("aes-256-cbc", aesKey, iv);
  const data = Buffer.concat([iv, cipher.update(pfx), cipher.final()]);
  const mac = crypto.nativeCrypto.createHmac("sha256", macKey).update(data).digest();
  const key = crypto.nativeCrypto.publicEncrypt(
    { key: wrappingKey, padding: crypto.nativeCrypto.constants.RSA_PKCS1_OAEP_PADDING, oaepHash: "sha256" },
    Buffer.concat([aesKey, macKey, password])
  );
  return { key: key.toString("base64"), data: data.toString("base64"), mac: mac.toString("base64") };
};

const base64Length = (bytes: number) => Math.ceil(bytes / 3) * 4;

// A stand-in exactly as long as a sealed .pfx of this size, so a script's length can be checked before the server
// is asked for a key.
export const sealedPfxPlaceholder = (pfxBytes: number): TSealedPfx => ({
  key: "A".repeat(base64Length(WINDOWS_STORE_KEY_BITS / 8)),
  data: "A".repeat(base64Length(IV_BYTES + (Math.floor(pfxBytes / 16) + 1) * 16)),
  mac: "A".repeat(base64Length(32))
});
