import nodeCrypto from "node:crypto";

import { TIntegrationAuths } from "@app/db/schemas";
import { crypto, SymmetricKeySize } from "@app/lib/crypto/cryptography";
import { generateUserSrpKeys } from "@app/lib/crypto/srp";

import {
  areLegacyRowStampsEqual,
  decryptLegacySecretFields,
  getProjectKeyFromBot,
  getProjectKeyFromMemberPassword,
  hasLegacyIntegrationCredentials,
  unwrapLegacyProjectKey
} from "./legacy-project-migration-fns";

vi.mock("@app/lib/logger", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }
}));

const newProjectKey = () => nodeCrypto.randomBytes(16).toString("hex");

const encryptForProject = (plaintext: string, projectKey: string) =>
  crypto.encryption().symmetric().encrypt({ plaintext, key: projectKey, keySize: SymmetricKeySize.Bits128 });

const legacySecretRow = (projectKey: string, fields: { key: string; value: string; comment?: string }) => {
  const key = encryptForProject(fields.key, projectKey);
  const value = encryptForProject(fields.value, projectKey);
  const comment = fields.comment ? encryptForProject(fields.comment, projectKey) : undefined;
  return {
    secretKeyCiphertext: key.ciphertext,
    secretKeyIV: key.iv,
    secretKeyTag: key.tag,
    secretValueCiphertext: value.ciphertext,
    secretValueIV: value.iv,
    secretValueTag: value.tag,
    secretCommentCiphertext: comment?.ciphertext ?? null,
    secretCommentIV: comment?.iv ?? null,
    secretCommentTag: comment?.tag ?? null
  };
};

describe("legacy project migration fns", () => {
  beforeAll(async () => {
    delete process.env.FIPS_ENABLED;
    await crypto.initialize(async () => null);
  });

  describe("decryptLegacySecretFields", () => {
    test("should decrypt a secret's key, value and comment with the project key", () => {
      // Setup
      const projectKey = newProjectKey();
      const row = legacySecretRow(projectKey, { key: "DB_URL", value: "postgres://db", comment: "primary" });

      // Action
      const decrypted = decryptLegacySecretFields(row, projectKey);

      // Assert
      expect(decrypted).toEqual({ key: "DB_URL", value: "postgres://db", comment: "primary" });
    });

    test("should return an empty comment when the secret has none", () => {
      // Setup
      const projectKey = newProjectKey();
      const row = legacySecretRow(projectKey, { key: "A", value: "" });

      // Action
      const decrypted = decryptLegacySecretFields(row, projectKey);

      // Assert
      expect(decrypted).toEqual({ key: "A", value: "", comment: "" });
    });

    test("should throw when the key is not the one the secret was encrypted with", () => {
      // Setup
      const row = legacySecretRow(newProjectKey(), { key: "A", value: "b" });

      // Action
      const decrypt = () => decryptLegacySecretFields(row, newProjectKey());

      // Assert
      expect(decrypt).toThrow();
    });
  });

  describe("unwrapLegacyProjectKey", () => {
    test("should open a copy of the project key with the receiver's private key and the sender's public key", async () => {
      // Setup
      const projectKey = newProjectKey();
      const sender = await crypto.encryption().asymmetric().generateKeyPair();
      const receiver = await crypto.encryption().asymmetric().generateKeyPair();
      const wrapped = crypto.encryption().asymmetric().encrypt(projectKey, receiver.publicKey, sender.privateKey);

      // Action
      const unwrapped = unwrapLegacyProjectKey({
        encryptedProjectKey: wrapped.ciphertext,
        nonce: wrapped.nonce,
        senderPublicKey: sender.publicKey,
        receiverPrivateKey: receiver.privateKey
      });

      // Assert
      expect(unwrapped).toBe(projectKey);
    });
  });

  describe("getProjectKeyFromMemberPassword", () => {
    const setupMember = async (password: string) => {
      const projectKey = newProjectKey();
      const sender = await crypto.encryption().asymmetric().generateKeyPair();
      const keys = await generateUserSrpKeys("member@localhost.local", password);
      const wrapped = crypto.encryption().asymmetric().encrypt(projectKey, keys.publicKey, sender.privateKey);
      const memberKey = {
        encryptionVersion: 2,
        protectedKey: keys.protectedKey,
        protectedKeyIV: keys.protectedKeyIV,
        protectedKeyTag: keys.protectedKeyTag,
        encryptedPrivateKey: keys.encryptedPrivateKey,
        iv: keys.encryptedPrivateKeyIV,
        tag: keys.encryptedPrivateKeyTag,
        salt: keys.salt,
        encryptedProjectKey: wrapped.ciphertext,
        projectKeyNonce: wrapped.nonce,
        senderPublicKey: sender.publicKey
      };
      return { projectKey, memberKey };
    };

    test("should open the project key with the member's password", async () => {
      // Setup
      const { projectKey, memberKey } = await setupMember("old-password");

      // Action
      const unwrapped = await getProjectKeyFromMemberPassword(memberKey, "old-password");

      // Assert
      expect(unwrapped).toBe(projectKey);
    });

    test("should reject a different password", async () => {
      // Setup
      const { memberKey } = await setupMember("old-password");

      // Action
      const unwrap = getProjectKeyFromMemberPassword(memberKey, "new-password");

      // Assert
      await expect(unwrap).rejects.toThrow();
    });
  });

  describe("getProjectKeyFromBot", () => {
    test("should return nothing for a bot that was never given the project key", () => {
      // Setup
      const bot = {
        isActive: false,
        encryptedProjectKey: null,
        encryptedProjectKeyNonce: null,
        sender: { publicKey: null }
      } as unknown as Parameters<typeof getProjectKeyFromBot>[0];

      // Action
      const projectKey = getProjectKeyFromBot(bot);

      // Assert
      expect(projectKey).toBeUndefined();
    });
  });

  describe("hasLegacyIntegrationCredentials", () => {
    test("should be true only when a credential is still in the legacy columns", () => {
      // Setup
      const withAccess = { accessCiphertext: "x" } as TIntegrationAuths;
      const migratedOnly = {
        accessCiphertext: null,
        encryptedAccess: Buffer.from("x")
      } as unknown as TIntegrationAuths;

      // Action
      const results = [hasLegacyIntegrationCredentials(withAccess), hasLegacyIntegrationCredentials(migratedOnly)];

      // Assert
      expect(results).toEqual([true, false]);
    });
  });

  describe("areLegacyRowStampsEqual", () => {
    const at = new Date("2026-01-01T00:00:00Z");
    const base = {
      secrets: [
        { id: "b", version: 1, updatedAt: at },
        { id: "a", version: 2, updatedAt: at }
      ],
      versionIds: ["v2", "v1"],
      integrationAuths: [{ id: "i", updatedAt: at }]
    };

    test("should match the same rows read in a different order", () => {
      // Setup
      const reordered = {
        secrets: [...base.secrets].reverse(),
        versionIds: [...base.versionIds].reverse(),
        integrationAuths: base.integrationAuths
      };

      // Action
      const equal = areLegacyRowStampsEqual(base, reordered);

      // Assert
      expect(equal).toBe(true);
    });

    test.each([
      ["a secret was updated", { ...base, secrets: [base.secrets[0], { ...base.secrets[1], version: 3 }] }],
      ["a secret was added", { ...base, secrets: [...base.secrets, { id: "c", version: 1, updatedAt: at }] }],
      ["a version was added", { ...base, versionIds: [...base.versionIds, "v3"] }],
      [
        "an integration credential changed",
        { ...base, integrationAuths: [{ id: "i", updatedAt: new Date("2026-02-01T00:00:00Z") }] }
      ]
    ])("should not match when %s", (_, changed) => {
      // Action
      const equal = areLegacyRowStampsEqual(base, changed);

      // Assert
      expect(equal).toBe(false);
    });
  });
});
