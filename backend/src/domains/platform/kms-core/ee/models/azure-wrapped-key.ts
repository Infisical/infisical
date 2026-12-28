import RE2 from "re2";

import { RuleViolationError } from "@app/domains/lib/errors";

// RSA-OAEP-256 through Key Vault's wrapkey, with the key version that wrapped it in an ASCII header. Another
// algorithm takes another byte, never this one.
const FORMAT_RSA_OAEP_256 = 0x01;
const HEADER_LENGTH = 2;
const MAX_KEY_VERSION_LENGTH = 64;
// RSA 4096, the largest key a vault holds, gives 512 bytes.
const MAX_CIPHERTEXT_LENGTH = 1024;

// Key Vault issues 32 hex characters. Wider than that so a change on Azure's side still parses, and never wider
// than what is safe as a URL path segment: the version goes into the unwrapkey path.
const KEY_VERSION = new RE2("^[0-9a-zA-Z]{1,64}$");

const malformed = () =>
  new RuleViolationError({
    message: "This project key was not wrapped by Azure Key Vault, or its stored value is damaged."
  });

// What an Azure Key Vault external KMS stores for a wrapped project data key:
// [0x01][N][N ASCII bytes: key version][ciphertext]. Frozen: every project on an Azure key holds one. Key Vault's
// ciphertext does not name the key version, and a key rotated in Azure only opens older blobs through the version
// that wrapped them. The vault and key name are never read from here: the bytes can come from a caller (a project
// key backup), so they only ever choose among the configured key's versions.
export class AzureWrappedKey {
  private constructor(
    readonly keyVersion: string,
    readonly ciphertext: Buffer
  ) {}

  static isKeyVersion(value: string): boolean {
    return KEY_VERSION.test(value);
  }

  static create(input: { keyVersion: string; ciphertext: Buffer }): AzureWrappedKey {
    if (!AzureWrappedKey.isKeyVersion(input.keyVersion)) throw malformed();
    if (input.ciphertext.length < 1 || input.ciphertext.length > MAX_CIPHERTEXT_LENGTH) throw malformed();
    return new AzureWrappedKey(input.keyVersion, input.ciphertext);
  }

  static fromBytes(blob: Buffer): AzureWrappedKey {
    if (blob.length <= HEADER_LENGTH || blob[0] !== FORMAT_RSA_OAEP_256) throw malformed();
    const versionLength = blob[1];
    if (versionLength < 1 || versionLength > MAX_KEY_VERSION_LENGTH) throw malformed();
    const ciphertextStart = HEADER_LENGTH + versionLength;
    if (blob.length <= ciphertextStart) throw malformed();
    return AzureWrappedKey.create({
      keyVersion: blob.subarray(HEADER_LENGTH, ciphertextStart).toString("latin1"),
      ciphertext: blob.subarray(ciphertextStart)
    });
  }

  toBytes(): Buffer<ArrayBuffer> {
    const version = Buffer.from(this.keyVersion, "latin1");
    return Buffer.concat([Buffer.from([FORMAT_RSA_OAEP_256, version.length]), version, this.ciphertext]);
  }
}
