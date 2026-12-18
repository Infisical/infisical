import nodeCrypto from "node:crypto";

import { TIntegrationAuths } from "@app/db/schemas";
import { crypto, SymmetricKeySize } from "@app/lib/crypto/cryptography";
import { getAllSecretReferences } from "@app/services/secret-v2-bridge/secret-reference-fns";

import {
  areLegacyRowStampsEqual,
  countOf,
  createThrowawayCipherPair,
  decryptLegacySecretFields,
  currentVersionRowId,
  findSecretKeyConflicts,
  findSecretsMissingCurrentVersion,
  findUpgradeProblems,
  firstIntegrationCredentialCiphertext,
  fitsSecretReferenceColumns,
  formatByteSize,
  getProjectKeyFromBot,
  hasLegacyIntegrationCredentials,
  toComparableSecretFields,
  unwrapLegacyProjectKey
} from "./legacy-project-migration-fns";
import { LegacyProjectVerificationReason, LegacyProjectVerificationTable } from "./legacy-project-migration-types";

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

  describe("findUpgradeProblems", () => {
    const upgraded = (id: string, value: string) => ({ id, value });
    const check = (rows: { id: string; value: string }[]) =>
      findUpgradeProblems({
        table: LegacyProjectVerificationTable.Secrets,
        expected: [
          { id: "a", fields: { value: "one" } },
          { id: "b", fields: { value: "two" } }
        ],
        upgraded: rows,
        read: (row) => {
          if (row.value === "corrupt") throw new Error("bad ciphertext");
          return { value: row.value };
        }
      });

    test("should report nothing when every row has a matching upgraded copy", () => {
      // Action
      const problems = check([upgraded("a", "one"), upgraded("b", "two")]);

      // Assert
      expect(problems).toEqual([]);
    });

    test("should name missing, undecryptable, mismatched and unexpected rows without their values", () => {
      // Action
      const problems = check([upgraded("a", "corrupt"), upgraded("c", "three")]);
      const mismatch = check([upgraded("a", "one"), upgraded("b", "changed")]);

      // Assert
      expect(problems).toEqual([
        {
          table: LegacyProjectVerificationTable.Secrets,
          id: "a",
          reason: LegacyProjectVerificationReason.Undecryptable
        },
        { table: LegacyProjectVerificationTable.Secrets, id: "b", reason: LegacyProjectVerificationReason.Missing },
        { table: LegacyProjectVerificationTable.Secrets, id: "c", reason: LegacyProjectVerificationReason.Unexpected }
      ]);
      expect(mismatch).toEqual([
        {
          table: LegacyProjectVerificationTable.Secrets,
          id: "b",
          reason: LegacyProjectVerificationReason.Mismatch,
          fields: ["value"]
        }
      ]);
    });
  });

  describe("findSecretsMissingCurrentVersion", () => {
    test("should find secrets with no version row for their current version", () => {
      // Setup
      const secrets = [
        { id: "complete", version: 2 },
        { id: "no-history", version: 1 },
        { id: "ahead", version: 3 }
      ];
      const versions = [
        { secretId: "complete", version: 1 },
        { secretId: "complete", version: 2 },
        { secretId: "ahead", version: 1 },
        { secretId: "ahead", version: 2 }
      ];

      // Action
      const missing = findSecretsMissingCurrentVersion(secrets, versions);

      // Assert
      expect(missing.map(({ id }) => id)).toEqual(["no-history", "ahead"]);
    });

    test("should give the added version row the same id every time", () => {
      // Action
      const ids = [
        currentVersionRowId("secret", 3),
        currentVersionRowId("secret", 3),
        currentVersionRowId("secret", 4)
      ];

      // Assert
      expect(ids[0]).toBe(ids[1]);
      expect(ids[0]).not.toBe(ids[2]);
    });
  });

  describe("findSecretKeyConflicts", () => {
    const secret = (id: string, folderId: string, key: string, type = "shared") => ({
      row: { id, folderId, type },
      key
    });

    test("should report shared names used twice in a folder, but not across folders or for personal overrides", () => {
      // Setup
      const secrets = [
        secret("1", "root", "DUP"),
        secret("2", "root", "DUP"),
        secret("3", "other", "DUP"),
        secret("4", "root", "DUP", "personal"),
        secret("5", "root", "UNIQUE")
      ];

      // Action
      const conflicts = findSecretKeyConflicts({ secrets, versions: [] });

      // Assert
      expect(conflicts.duplicateKeys).toEqual([{ folderId: "root", key: "DUP", count: 2 }]);
      expect(conflicts.tooLongSecretIds).toEqual([]);
    });

    test("should report names longer than 500 characters in secrets and in their history", () => {
      // Setup
      const longKey = "K".repeat(501);

      // Action
      const inSecrets = findSecretKeyConflicts({ secrets: [secret("1", "root", longKey)], versions: [] });
      const inHistory = findSecretKeyConflicts({
        secrets: [secret("2", "root", "K".repeat(500))],
        versions: [{ key: longKey }]
      });

      // Assert
      expect(inSecrets.tooLongSecretIds).toEqual(["1"]);
      expect(inHistory).toMatchObject({ tooLongSecretIds: [], hasTooLongVersionKeys: true });
    });
  });

  describe("toComparableSecretFields", () => {
    test("should treat missing optional fields the same however they are empty", () => {
      // Setup
      const base = { version: 1, type: "shared", folderId: "f" };

      // Action
      const fromNulls = toComparableSecretFields({
        ...base,
        userId: null,
        skipMultilineEncoding: null,
        reminderNote: null,
        reminderRepeatDays: null,
        metadata: null
      });
      const fromUndefined = toComparableSecretFields({ ...base, skipMultilineEncoding: false });

      // Assert
      expect(fromNulls).toEqual(fromUndefined);
    });
  });

  describe("fitsSecretReferenceColumns", () => {
    test("should leave out references longer than the reference columns hold", () => {
      // Setup
      const reference = { environment: "dev", secretPath: "/app", secretKey: "KEY" };

      // Action
      const results = [
        fitsSecretReferenceColumns(reference),
        fitsSecretReferenceColumns({ ...reference, environment: "e".repeat(256) }),
        fitsSecretReferenceColumns({ ...reference, secretPath: `/${"p".repeat(255)}` }),
        fitsSecretReferenceColumns({ ...reference, secretKey: "K".repeat(501) }),
        fitsSecretReferenceColumns({ ...reference, targetProjectSlug: "other" }),
        fitsSecretReferenceColumns({ ...reference, targetProjectSlug: "s".repeat(256) })
      ];

      // Assert
      expect(results).toEqual([true, false, false, false, true, false]);
    });

    test("should leave out a cross-project reference that names no secret", () => {
      // Setup
      // eslint-disable-next-line no-template-curly-in-string -- secret references, not interpolation
      const value = "${@other.dev} ${@other.dev.app.KEY} ${dev.KEY}";

      // Action
      const kept = getAllSecretReferences(value).nestedReferences.filter(fitsSecretReferenceColumns);

      // Assert
      expect(kept).toEqual([
        { targetProjectSlug: "other", environment: "dev", secretPath: "/app", secretKey: "KEY" },
        { environment: "dev", secretPath: "/", secretKey: "KEY" }
      ]);
    });
  });

  describe("createThrowawayCipherPair", () => {
    test("should encrypt, decrypt and index values with a key of its own", async () => {
      // Setup
      const value = Buffer.from("postgres://user:pass@db");
      const first = createThrowawayCipherPair();
      const second = createThrowawayCipherPair();

      // Action
      const { cipherTextBlob } = first.encryptor({ plainText: value });
      const indexes = await Promise.all([
        first.generateSecretBlindIndex(value),
        first.generateSecretBlindIndex(value),
        second.generateSecretBlindIndex(value)
      ]);

      // Assert
      expect(first.decryptor({ cipherTextBlob }).toString()).toBe(value.toString());
      expect(() => second.decryptor({ cipherTextBlob })).toThrow();
      expect(indexes[0]).toBe(indexes[1]);
      expect(indexes[0]).not.toBe(indexes[2]);
    });
  });

  describe("formatByteSize", () => {
    test("should show bytes below a megabyte and megabytes from there", () => {
      // Action
      const sizes = [formatByteSize(1000), formatByteSize(1024 * 1024), formatByteSize(1.5 * 1024 * 1024)];

      // Assert
      expect(sizes).toEqual(["1000 bytes", "1.0 MB", "1.5 MB"]);
    });
  });

  describe("countOf", () => {
    test("should use the singular only for one", () => {
      // Action
      const counts = [countOf(0, "folder"), countOf(1, "folder"), countOf(2, "secret version")];

      // Assert
      expect(counts).toEqual(["0 folders", "1 folder", "2 secret versions"]);
    });
  });

  describe("firstIntegrationCredentialCiphertext", () => {
    test("should pick the first credential that is fully stored, or nothing", () => {
      // Setup
      const refreshOnly = {
        accessCiphertext: "partial",
        accessIV: null,
        accessTag: null,
        refreshCiphertext: "r",
        refreshIV: "ri",
        refreshTag: "rt"
      } as unknown as TIntegrationAuths;
      const none = {} as TIntegrationAuths;

      // Action
      const results = [firstIntegrationCredentialCiphertext(refreshOnly), firstIntegrationCredentialCiphertext(none)];

      // Assert
      expect(results).toEqual([{ ciphertext: "r", iv: "ri", tag: "rt" }, undefined]);
    });
  });
});
