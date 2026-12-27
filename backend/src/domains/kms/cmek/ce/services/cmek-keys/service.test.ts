import { randomUUID } from "node:crypto";

import { ProjectMembershipRole } from "@app/db/schemas";
import { TActorContext } from "@app/domains/lib/actor-context";
import { ReadFrom } from "@app/domains/lib/data-access";
import { EntityNotFoundError, PermissionDeniedError, RuleViolationError } from "@app/domains/lib/errors";
import { KmsKeyUsage } from "@app/domains/platform/kms-core/ce/module";
import { ProjectPermissionCmekActions } from "@app/domains/platform/projects/ce/module";
import { SymmetricKeyAlgorithm } from "@app/lib/crypto/cipher";
import { HmacAlgorithm } from "@app/lib/crypto/hmac";
import { KemAlgorithm } from "@app/lib/crypto/kem";
import { AsymmetricKeyAlgorithm } from "@app/lib/crypto/sign";
import { DatabaseErrorCode } from "@app/lib/error-codes";
import { DatabaseError } from "@app/lib/errors";
import { logger } from "@app/lib/logger";

import { buildCmek } from "../../testing/build-cmek";
import { TCmekKeysService, TImportCmekEntry } from "./service";

vi.mock("@app/lib/logger", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }
}));

vi.mock("@app/lib/crypto/kem", async (importOriginal) => {
  const { fakeKemService } = await import("../../testing/fake-kem-service");
  return { ...(await importOriginal<object>()), kemService: fakeKemService };
});

const { Admin, Member, Viewer, NoAccess, KmsCryptographicOperator } = ProjectMembershipRole;

const SIGNING_KEY = {
  keyUsage: KmsKeyUsage.SIGN_VERIFY,
  encryptionAlgorithm: AsymmetricKeyAlgorithm.ECC_NIST_P256
} as const;
const KEM_KEY = {
  keyUsage: KmsKeyUsage.ENCAPSULATE_DECAPSULATE,
  encryptionAlgorithm: KemAlgorithm.ML_KEM_768
} as const;
const AES_KEY = {
  keyUsage: KmsKeyUsage.ENCRYPT_DECRYPT,
  encryptionAlgorithm: SymmetricKeyAlgorithm.AES_GCM_256
} as const;

const FOREIGN_KEY_FAULT = new DatabaseError({
  error: Object.assign(new Error("violates foreign key constraint"), { code: DatabaseErrorCode.ForeignKeyViolation })
});

const PQC_REFUSAL =
  "Your license does not include PQC algorithms. Please upgrade to the Enterprise plan to use a PQC algorithm.";

const publishRefusal = (name: string) =>
  `Key '${name}' can't publish its public key. Only sign-verify keys using RSA, ECC or ED25519 can be published.`;

const refusal = (message: string) => new RuleViolationError({ message });
const missing = (message: string) => new EntityNotFoundError({ message });

const failureOf = (promise: Promise<unknown>) =>
  promise.then(
    () => {
      throw new Error("Expected a refusal");
    },
    (err: Error) => err
  );

const importEntry = (name: string, overrides: Partial<TImportCmekEntry> = {}): TImportCmekEntry => ({
  name,
  algorithm: SymmetricKeyAlgorithm.AES_GCM_256,
  keyUsage: KmsKeyUsage.ENCRYPT_DECRYPT,
  keyMaterial: Buffer.alloc(32, 1).toString("base64"),
  ...overrides
});

type TKeyOperation = {
  name: string;
  action: ProjectPermissionCmekActions;
  // Whether a disabled key is refused, and if that comes before the actor's permission is looked at.
  disabled: "allowed" | "refused-before-permission" | "refused-after-permission";
  notFound: (keyId: string) => string;
  run: (service: TCmekKeysService, keyId: string, actor: TActorContext) => Promise<unknown>;
};

const quoted = (keyId: string) => `Key with ID "${keyId}" not found`;
const unquoted = (keyId: string) => `Key with ID ${keyId} not found`;

const keyOperations: TKeyOperation[] = [
  {
    name: "updateCmek",
    action: ProjectPermissionCmekActions.Edit,
    disabled: "allowed",
    notFound: unquoted,
    run: (service, keyId, actor) => service.updateCmek({ keyId, description: "changed", actor })
  },
  {
    name: "rotateCmek",
    action: ProjectPermissionCmekActions.Rotate,
    disabled: "refused-before-permission",
    notFound: unquoted,
    run: (service, keyId, actor) => service.rotateCmek({ keyId, actor })
  },
  {
    name: "deleteCmek",
    action: ProjectPermissionCmekActions.Delete,
    disabled: "allowed",
    notFound: unquoted,
    run: (service, keyId, actor) => service.deleteCmek({ keyId, actor })
  },
  {
    name: "getCmekById",
    action: ProjectPermissionCmekActions.Read,
    disabled: "allowed",
    notFound: quoted,
    run: (service, keyId, actor) => service.getCmekById({ keyId, actor })
  },
  {
    name: "getPublicKey",
    action: ProjectPermissionCmekActions.Read,
    disabled: "refused-after-permission",
    notFound: quoted,
    run: (service, keyId, actor) => service.getPublicKey({ keyId, actor })
  },
  {
    name: "exportPrivateKey",
    action: ProjectPermissionCmekActions.ExportPrivateKey,
    disabled: "refused-before-permission",
    notFound: quoted,
    run: (service, keyId, actor) => service.exportPrivateKey({ keyId, actor })
  }
];

describe("CmekKeysService refusals", () => {
  describe.each(keyOperations)("$name", ({ name, run, action, disabled, notFound }) => {
    test("should answer missing, reserved and other orgs' keys with the same 404", async () => {
      // Setup
      const cmek = buildCmek();
      const missingId = randomUUID();
      const reserved = await cmek.newKey({ isReserved: true });
      const own = await cmek.newKey();
      const foreigner = cmek.newActor(Admin, { orgId: randomUUID() });

      // Action
      const failures = [
        await failureOf(run(cmek.cmekKeysService, missingId, cmek.newActor(Admin))),
        await failureOf(run(cmek.cmekKeysService, reserved.id, cmek.newActor(Admin))),
        await failureOf(run(cmek.cmekKeysService, own.id, foreigner))
      ];

      // Assert
      expect(failures).toEqual([missingId, reserved.id, own.id].map((id) => missing(notFound(id))));
      expect(await cmek.kmsKeyService.findKeyById(own.id)).toEqual(own);
    });

    test("should refuse a key of no project before anything else about it", async () => {
      // Setup
      const cmek = buildCmek();
      const key = await cmek.newKey({ projectId: undefined, isDisabled: true });

      // Action
      const failure = await failureOf(run(cmek.cmekKeysService, key.id, cmek.newActor()));

      // Assert
      expect(failure).toEqual(refusal("Key is not customer managed"));
    });

    test("should refuse an actor whose role doesn't allow it and leave the key as it was", async () => {
      // Setup
      const cmek = buildCmek();
      const key = await cmek.newKey(SIGNING_KEY);

      // Action
      const denied = await failureOf(run(cmek.cmekKeysService, key.id, cmek.newActor(NoAccess)));
      const outsider = await failureOf(run(cmek.cmekKeysService, key.id, cmek.newActor()));

      // Assert
      expect(denied).toMatchObject({ name: "PermissionDenied", denial: { action } });
      expect(outsider).toBeInstanceOf(PermissionDeniedError);
      expect(await cmek.kmsKeyService.findKeyById(key.id)).toEqual(key);
    });

    test(`should treat a disabled key as ${disabled}`, async () => {
      // Setup
      const cmek = buildCmek();
      const key = await cmek.newKey({ ...(name === "getPublicKey" ? SIGNING_KEY : AES_KEY), isDisabled: true });

      // Action
      const denied = await failureOf(run(cmek.cmekKeysService, key.id, cmek.newActor(NoAccess)));
      const allowed = await run(cmek.cmekKeysService, key.id, cmek.newActor(Admin)).then(
        () => "allowed",
        (err: Error) => err
      );

      // Assert
      const isDisabled = refusal("Key is disabled");
      const lacksPermission = expect.objectContaining({
        name: "PermissionDenied",
        denial: expect.objectContaining({ action }) as unknown
      }) as unknown;
      expect(denied).toEqual(disabled === "refused-before-permission" ? isDisabled : lacksPermission);
      expect(allowed).toEqual(disabled === "allowed" ? "allowed" : isDisabled);
    });
  });
});

describe("CmekKeysService reads", () => {
  test("should look the key up on the primary only to read its public key or export it", async () => {
    // Setup
    const { cmekKeysService, kmsKeyService, newActor } = buildCmek();
    const lookup = vi.spyOn(kmsKeyService, "findKeyById");
    const actor = newActor(Admin);

    // Action
    const onPrimary: string[] = [];
    for (const { name, run } of keyOperations) {
      lookup.mockClear();
      // eslint-disable-next-line no-await-in-loop
      await failureOf(run(cmekKeysService, randomUUID(), actor));
      if (lookup.mock.calls[0][1]?.readFrom === ReadFrom.Primary) onPrimary.push(name);
    }

    // Assert
    expect(onPrimary).toEqual(["getPublicKey", "exportPrivateKey"]);
  });

  test("should read the primary wherever key material or a public key leaves the service", async () => {
    // Setup
    const { cmekKeysService, kmsKeyService, newActor, newKey } = buildCmek();
    const key = await newKey({ ...SIGNING_KEY, isPublicKeyPublished: true });
    const actor = newActor(Admin);
    const reads = [
      vi.spyOn(kmsKeyService, "findKeyById"),
      vi.spyOn(kmsKeyService, "findKeys"),
      vi.spyOn(kmsKeyService, "getPublicKey"),
      vi.spyOn(kmsKeyService, "getKeyMaterial"),
      vi.spyOn(kmsKeyService, "getBulkKeyMaterial")
    ];

    // Action
    await cmekKeysService.getPublicKey({ keyId: key.id, actor });
    await cmekKeysService.exportPrivateKey({ keyId: key.id, actor });
    await cmekKeysService.bulkExportPrivateKeys({ keyIds: [key.id], actor });
    await cmekKeysService.getPublicJwks(key.id);

    // Assert
    expect(reads.map((read) => read.mock.calls.length)).toEqual([2, 1, 2, 1, 1]);
    reads.forEach((read) =>
      read.mock.calls.forEach(([, options]) => expect(options).toEqual({ readFrom: ReadFrom.Primary }))
    );
  });
});

describe("CmekKeysService.createCmek", () => {
  test("should create an enabled key at version 1", async () => {
    // Setup
    const { cmekKeysService, kmsKeyService, newActor, orgId, projectId } = buildCmek();

    // Action
    const created = await cmekKeysService.createCmek({
      ...AES_KEY,
      projectId,
      name: "payments",
      description: "Card data",
      isExportable: false,
      hasDeleteProtection: true,
      isPublicKeyPublished: false,
      actor: newActor(Member)
    });

    // Assert
    expect(created.toJSON()).toMatchObject({
      ...AES_KEY,
      orgId,
      projectId,
      name: "payments",
      description: "Card data",
      isDisabled: false,
      isExportable: false,
      hasDeleteProtection: true,
      isPublicKeyPublished: false,
      version: 1
    });
    expect(await kmsKeyService.findKeyById(created.id)).toMatchObject({ name: "payments", isReserved: false });
  });

  test("should need its own permission to publish the public key", async () => {
    // Setup
    const { cmekKeysService, newActor, projectId } = buildCmek();
    const input = { ...SIGNING_KEY, projectId, name: "signer", isPublicKeyPublished: true };

    // Action
    const denied = await failureOf(cmekKeysService.createCmek({ ...input, actor: newActor(Member) }));
    const created = await cmekKeysService.createCmek({ ...input, actor: newActor(Admin) });

    // Assert
    expect(denied).toMatchObject({ denial: { action: ProjectPermissionCmekActions.PublishPublicKey } });
    expect(created.toJSON().isPublicKeyPublished).toBe(true);
  });

  test("should refuse to publish a key with no publishable public key", async () => {
    // Setup
    const { cmekKeysService, kmsKeyService, newActor, projectId } = buildCmek();

    // Action
    const failure = await failureOf(
      cmekKeysService.createCmek({
        ...AES_KEY,
        projectId,
        name: "cipher",
        isPublicKeyPublished: true,
        actor: newActor(Admin)
      })
    );

    // Assert
    expect(failure).toEqual(refusal(publishRefusal("cipher")));
    expect(await kmsKeyService.findKeys({ projectId })).toEqual([]);
  });

  test("should refuse to publish for want of the permission, then of a publishable key, then of the plan", async () => {
    // Setup
    const { cmekKeysService, newActor, projectId } = buildCmek();
    const input = { projectId, name: "key", isPublicKeyPublished: true };
    const mlDsaKey = { keyUsage: KmsKeyUsage.SIGN_VERIFY, encryptionAlgorithm: AsymmetricKeyAlgorithm.ML_DSA_44 };

    // Action
    const byMember = await failureOf(cmekKeysService.createCmek({ ...AES_KEY, ...input, actor: newActor(Member) }));
    const byAdmin = await failureOf(cmekKeysService.createCmek({ ...mlDsaKey, ...input, actor: newActor(Admin) }));

    // Assert
    expect(byMember).toMatchObject({ denial: { action: ProjectPermissionCmekActions.PublishPublicKey } });
    expect(byAdmin).toEqual(refusal(publishRefusal("key")));
  });

  test("should pass on a database failure that isn't a taken name", async () => {
    // Setup
    const { cmekKeysService, kmsKeyService, newActor, projectId } = buildCmek();
    kmsKeyService.generateKmsKey = async () => {
      throw FOREIGN_KEY_FAULT;
    };

    // Action
    const failure = await failureOf(
      cmekKeysService.createCmek({ ...AES_KEY, projectId, name: "payments", actor: newActor(Admin) })
    );

    // Assert
    expect(failure).toBe(FOREIGN_KEY_FAULT);
  });

  test("should create a post-quantum key only on a plan that includes them", async () => {
    // Setup
    const { cmekKeysService, licenseService, newActor, orgId, projectId } = buildCmek();
    const input = { ...KEM_KEY, projectId, name: "kem", actor: newActor(Admin) };

    // Action
    const refused = await failureOf(cmekKeysService.createCmek(input));
    licenseService.setPlan(orgId, { kmsPqc: true });
    const created = await cmekKeysService.createCmek(input);

    // Assert
    expect(refused).toEqual(refusal(PQC_REFUSAL));
    expect(created.name).toBe("kem");
  });

  test("should name the key and project when the name is taken", async () => {
    // Setup
    const { cmekKeysService, newActor, newKey, projectId } = buildCmek();
    await newKey({ name: "payments" });

    // Action
    const failure = await failureOf(
      cmekKeysService.createCmek({ ...AES_KEY, projectId, name: "payments", actor: newActor(Admin) })
    );

    // Assert
    expect(failure).toEqual(
      refusal(`A KMS key with the name "payments" already exists for the project with ID "${projectId}"`)
    );
  });

  test("should refuse an actor who can't create keys", async () => {
    // Setup
    const { cmekKeysService, newActor, projectId } = buildCmek();

    // Action
    const failure = await failureOf(
      cmekKeysService.createCmek({ ...AES_KEY, projectId, name: "payments", actor: newActor(Viewer) })
    );

    // Assert
    expect(failure).toMatchObject({ denial: { action: ProjectPermissionCmekActions.Create } });
  });
});

describe("CmekKeysService.updateCmek", () => {
  test("should change only what it is given", async () => {
    // Setup
    const { cmekKeysService, kmsKeyService, newActor, newKey } = buildCmek();
    const key = await newKey({ description: "before" });

    // Action
    const updated = await cmekKeysService.updateCmek({
      keyId: key.id,
      name: "renamed",
      isDisabled: true,
      actor: newActor(Member)
    });

    // Assert
    expect(updated.toJSON()).toMatchObject({ name: "renamed", isDisabled: true, description: "before", version: 1 });
    expect(await kmsKeyService.findKeyById(key.id)).toMatchObject({ name: "renamed", isDisabled: true });
  });

  test("should need its own permission to publish and to unpublish", async () => {
    // Setup
    const { cmekKeysService, newActor, newKey } = buildCmek();
    const key = await newKey(SIGNING_KEY);
    const member = newActor(Member);

    // Action
    const failures = [
      await failureOf(cmekKeysService.updateCmek({ keyId: key.id, isPublicKeyPublished: true, actor: member })),
      await failureOf(cmekKeysService.updateCmek({ keyId: key.id, isPublicKeyPublished: false, actor: member }))
    ];
    const published = await cmekKeysService.updateCmek({
      keyId: key.id,
      isPublicKeyPublished: true,
      actor: newActor(Admin)
    });

    // Assert
    failures.forEach((failure) =>
      expect(failure).toMatchObject({ denial: { action: ProjectPermissionCmekActions.PublishPublicKey } })
    );
    expect(published.toJSON().isPublicKeyPublished).toBe(true);
  });

  test("should refuse to publish a key with no publishable public key but let it be marked unpublished", async () => {
    // Setup
    const { cmekKeysService, newActor, newKey } = buildCmek();
    const key = await newKey({ name: "cipher" });
    const actor = newActor(Admin);

    // Action
    const failure = await failureOf(cmekKeysService.updateCmek({ keyId: key.id, isPublicKeyPublished: true, actor }));
    const updated = await cmekKeysService.updateCmek({ keyId: key.id, isPublicKeyPublished: false, actor });

    // Assert
    expect(failure).toEqual(refusal(publishRefusal("cipher")));
    expect(updated.toJSON().isPublicKeyPublished).toBe(false);
  });

  test("should name the key and project when the new name is taken", async () => {
    // Setup
    const { cmekKeysService, kmsKeyService, newActor, newKey, projectId } = buildCmek();
    await newKey({ name: "taken" });
    const key = await newKey({ name: "mine" });

    // Action
    const failure = await failureOf(
      cmekKeysService.updateCmek({ keyId: key.id, name: "taken", actor: newActor(Admin) })
    );

    // Assert
    expect(failure).toEqual(
      refusal(`A KMS key with the name "taken" already exists for the project with ID "${projectId}"`)
    );
    expect(await kmsKeyService.findKeyById(key.id)).toMatchObject({ name: "mine" });
  });

  test("should refuse to publish for want of the permission before the key's type", async () => {
    // Setup
    const { cmekKeysService, newActor, newKey } = buildCmek();
    const key = await newKey(AES_KEY);

    // Action
    const failure = await failureOf(
      cmekKeysService.updateCmek({ keyId: key.id, isPublicKeyPublished: true, actor: newActor(Member) })
    );

    // Assert
    expect(failure).toMatchObject({ denial: { action: ProjectPermissionCmekActions.PublishPublicKey } });
  });

  test("should pass on a database failure that isn't a taken name", async () => {
    // Setup
    const { cmekKeysService, kmsKeyService, newActor, newKey } = buildCmek();
    const key = await newKey();
    kmsKeyService.updateKeyAttributes = async () => {
      throw FOREIGN_KEY_FAULT;
    };

    // Action
    const failure = await failureOf(
      cmekKeysService.updateCmek({ keyId: key.id, name: "renamed", actor: newActor(Admin) })
    );

    // Assert
    expect(failure).toBe(FOREIGN_KEY_FAULT);
  });

  test("should succeed when the cached JWKS can't be cleared", async () => {
    // Setup
    const { cmekKeysService, kmsKeyService, keyStore, newActor, newKey } = buildCmek();
    const key = await newKey();
    const clear = vi.spyOn(keyStore, "deleteItem").mockRejectedValue(new Error("redis down"));

    // Action
    const updated = await cmekKeysService.updateCmek({ keyId: key.id, name: "renamed", actor: newActor(Admin) });

    // Assert
    expect(clear).toHaveBeenCalledExactlyOnceWith(`cmek-public-jwks:${key.id}`);
    expect(updated.name).toBe("renamed");
    expect(await kmsKeyService.findKeyById(key.id)).toMatchObject({ name: "renamed" });
  });
});

describe("CmekKeysService.rotateCmek", () => {
  test("should return the key at its new version", async () => {
    // Setup
    const { cmekKeysService, kmsKeyService, newActor, newKey } = buildCmek();
    const key = await newKey();

    // Action
    const rotated = await cmekKeysService.rotateCmek({ keyId: key.id, actor: newActor(Member) });

    // Assert
    expect(rotated.toJSON()).toEqual({ ...key, version: 2 });
    expect(await kmsKeyService.findKeyById(key.id)).toMatchObject({ version: 2 });
  });
});

describe("CmekKeysService.deleteCmek", () => {
  test("should return the key it deleted", async () => {
    // Setup
    const { cmekKeysService, kmsKeyService, newActor, newKey } = buildCmek();
    const key = await newKey();

    // Action
    const deleted = await cmekKeysService.deleteCmek({ keyId: key.id, actor: newActor(Member) });

    // Assert
    expect(deleted.id).toBe(key.id);
    expect(await kmsKeyService.findKeyById(key.id)).toBeUndefined();
  });

  test("should refuse a key with delete protection and keep it", async () => {
    // Setup
    const { cmekKeysService, kmsKeyService, newActor, newKey } = buildCmek();
    const key = await newKey({ hasDeleteProtection: true });

    // Action
    const failure = await failureOf(cmekKeysService.deleteCmek({ keyId: key.id, actor: newActor(Admin) }));

    // Assert
    expect(failure).toEqual(
      refusal(
        `Key with ID ${key.id} has delete protection enabled. Disable delete protection on the key before deleting it.`
      )
    );
    expect(await kmsKeyService.findKeyById(key.id)).toEqual(key);
  });
});

describe("CmekKeysService lookups", () => {
  test("should list a page of the project's own keys with the total", async () => {
    // Setup
    const { cmekKeysService, newActor, newKey, projectId } = buildCmek();
    await newKey({ name: "alpha" });
    await newKey({ name: "beta" });
    await newKey({ name: "reserved", isReserved: true });
    await newKey({ name: "elsewhere", projectId: randomUUID() });

    // Action
    const page = await cmekKeysService.listCmeks({ projectId, offset: 1, limit: 1, actor: newActor(Viewer) });

    // Assert
    expect(page.cmeks.map((cmek) => cmek.name)).toEqual(["beta"]);
    expect(page.totalCount).toBe(2);
  });

  test("should refuse to list keys to an actor who can't read them", async () => {
    // Setup
    const { cmekKeysService, newActor, projectId } = buildCmek();

    // Action
    const failure = await failureOf(
      cmekKeysService.listCmeks({ projectId, actor: newActor(KmsCryptographicOperator) })
    );

    // Assert
    expect(failure).toMatchObject({ denial: { action: ProjectPermissionCmekActions.Read } });
  });

  test("should find a key by name only for an actor of its org who can read keys", async () => {
    // Setup
    const { cmekKeysService, newActor, newKey, projectId } = buildCmek();
    const key = await newKey({ name: "payments" });
    await newKey({ name: "reserved", isReserved: true });
    const find = (name: string, actor: TActorContext) => cmekKeysService.getCmekByName({ name, projectId, actor });

    // Action
    const found = await find("payments", newActor(Viewer));
    const failures = [
      await failureOf(find("nope", newActor(Admin))),
      await failureOf(find("reserved", newActor(Admin))),
      await failureOf(find("payments", newActor(Admin, { orgId: randomUUID() })))
    ];
    const denied = await failureOf(find("payments", newActor(KmsCryptographicOperator)));

    // Assert
    expect(found.id).toBe(key.id);
    expect(failures).toEqual(
      ["nope", "reserved", "payments"].map((name) =>
        missing(`Key with name "${name}" not found for project with ID "${projectId}"`)
      )
    );
    expect(denied).toMatchObject({ denial: { action: ProjectPermissionCmekActions.Read } });
  });
});

describe("CmekKeysService.getPublicKey", () => {
  test.each([
    ["a signing key", SIGNING_KEY],
    ["a KEM key", KEM_KEY]
  ])("should give the public key of %s to an actor who may only use it", async (_, attributes) => {
    // Setup
    const { cmekKeysService, kmsKeyService, newActor, newKey, projectId } = buildCmek();
    const key = await newKey({ ...attributes, name: "pair" });

    // Action
    const result = await cmekKeysService.getPublicKey({ keyId: key.id, actor: newActor(KmsCryptographicOperator) });

    // Assert
    const expected = await kmsKeyService.getPublicKey({ kmsId: key.id });
    expect(result).toEqual({ publicKey: expected.toString("base64"), projectId, keyName: "pair" });
  });
});

describe("CmekKeysService.getPublicJwks", () => {
  test("should serve a published key and keep serving it from the cache until the key changes", async () => {
    // Setup
    const { cmekKeysService, kmsKeyService, newActor, newKey } = buildCmek();
    const key = await newKey({ ...SIGNING_KEY, isPublicKeyPublished: true });

    // Action
    const served = await cmekKeysService.getPublicJwks(key.id);
    await kmsKeyService.updateKeyAttributes(key.id, { isDisabled: true });
    const cached = await cmekKeysService.getPublicJwks(key.id);
    await cmekKeysService.updateCmek({ keyId: key.id, description: "changed", actor: newActor(Admin) });
    const afterChange = await failureOf(cmekKeysService.getPublicJwks(key.id));

    // Assert
    expect(served.keys).toEqual([
      expect.objectContaining({ kid: `${key.id}:v1`, kty: "EC", crv: "P-256", alg: "ES256", use: "sig" })
    ]);
    expect(cached).toEqual(served);
    expect(afterChange).toEqual(missing(`KMS key with ID '${key.id}' not found`));
  });

  test("should stop serving a deleted key at once", async () => {
    // Setup
    const { cmekKeysService, newActor, newKey } = buildCmek();
    const key = await newKey({ ...SIGNING_KEY, isPublicKeyPublished: true });
    await cmekKeysService.getPublicJwks(key.id);

    // Action
    await cmekKeysService.deleteCmek({ keyId: key.id, actor: newActor(Admin) });

    // Assert
    const failure = await failureOf(cmekKeysService.getPublicJwks(key.id));
    expect(failure).toEqual(missing(`KMS key with ID '${key.id}' not found`));
  });

  test("should not leave a hidden key served by a fetch that ran while it was being hidden or deleted", async () => {
    // Setup
    const { cmekKeysService, kmsKeyService, newActor, newKey } = buildCmek();
    const [disabled, unpublished, deleted] = [
      await newKey({ ...SIGNING_KEY, isPublicKeyPublished: true }),
      await newKey({ ...SIGNING_KEY, isPublicKeyPublished: true }),
      await newKey({ ...SIGNING_KEY, isPublicKeyPublished: true })
    ];
    const updateKeyAttributes = kmsKeyService.updateKeyAttributes.bind(kmsKeyService);
    const deleteKey = kmsKeyService.deleteKey.bind(kmsKeyService);
    kmsKeyService.updateKeyAttributes = async (keyId, changes) => {
      await cmekKeysService.getPublicJwks(keyId);
      return updateKeyAttributes(keyId, changes);
    };
    kmsKeyService.deleteKey = async (keyId) => {
      await cmekKeysService.getPublicJwks(keyId);
      return deleteKey(keyId);
    };
    const actor = newActor(Admin);

    // Action
    await cmekKeysService.updateCmek({ keyId: disabled.id, isDisabled: true, actor });
    await cmekKeysService.updateCmek({ keyId: unpublished.id, isPublicKeyPublished: false, actor });
    await cmekKeysService.deleteCmek({ keyId: deleted.id, actor });

    // Assert
    const keyIds = [disabled.id, unpublished.id, deleted.id];
    const failures = await Promise.all(keyIds.map((keyId) => failureOf(cmekKeysService.getPublicJwks(keyId))));
    expect(failures).toEqual(keyIds.map((keyId) => missing(`KMS key with ID '${keyId}' not found`)));
  });

  test("should answer missing, unpublished, disabled and reserved keys alike", async () => {
    // Setup
    const { cmekKeysService, newKey } = buildCmek();
    const keyIds = [
      randomUUID(),
      (await newKey(SIGNING_KEY)).id,
      (await newKey({ ...SIGNING_KEY, isPublicKeyPublished: true, isDisabled: true })).id,
      (await newKey({ ...SIGNING_KEY, isPublicKeyPublished: true, isReserved: true })).id
    ];

    // Action
    const failures = await Promise.all(keyIds.map((keyId) => failureOf(cmekKeysService.getPublicJwks(keyId))));

    // Assert
    expect(failures).toEqual(keyIds.map((keyId) => missing(`KMS key with ID '${keyId}' not found`)));
  });
});

describe("CmekKeysService.exportPrivateKey", () => {
  test("should give the key material only to an actor who may export it", async () => {
    // Setup
    const { cmekKeysService, kmsKeyService, newActor, newKey, projectId } = buildCmek();
    const key = await newKey({ name: "payments" });

    // Action
    const denied = await failureOf(cmekKeysService.exportPrivateKey({ keyId: key.id, actor: newActor(Member) }));
    const exported = await cmekKeysService.exportPrivateKey({ keyId: key.id, actor: newActor(Admin) });

    // Assert
    const material = await kmsKeyService.getKeyMaterial({ kmsId: key.id });
    expect(denied).toMatchObject({ denial: { action: ProjectPermissionCmekActions.ExportPrivateKey } });
    expect(exported).toEqual({ privateKey: material.toString("base64"), projectId, keyName: "payments" });
  });

  test("should refuse a key marked not exportable, after the permission", async () => {
    // Setup
    const { cmekKeysService, newActor, newKey } = buildCmek();
    const key = await newKey({ isExportable: false });

    // Action
    const refused = await failureOf(cmekKeysService.exportPrivateKey({ keyId: key.id, actor: newActor(Admin) }));
    const denied = await failureOf(cmekKeysService.exportPrivateKey({ keyId: key.id, actor: newActor(Member) }));

    // Assert
    expect(refused).toEqual(refusal("You are not allowed to export this key"));
    expect(denied).toBeInstanceOf(PermissionDeniedError);
  });
});

describe("CmekKeysService.bulkExportPrivateKeys", () => {
  test("should export each key once, with the public key of the pairs", async () => {
    // Setup
    const { cmekKeysService, kmsKeyService, newActor, newKey, projectId } = buildCmek();
    const keys = [
      await newKey({ name: "cipher" }),
      await newKey({ ...SIGNING_KEY, name: "signer" }),
      await newKey(KEM_KEY)
    ];

    // Action
    const result = await cmekKeysService.bulkExportPrivateKeys({
      keyIds: [...keys, keys[0]].map((key) => key.id),
      actor: newActor(Admin)
    });

    // Assert
    const [cipher, signer, kem] = keys;
    const materialOf = async (id: string) => (await kmsKeyService.getKeyMaterial({ kmsId: id })).toString("base64");
    const publicKeyOf = async (id: string) => (await kmsKeyService.getPublicKey({ kmsId: id })).toString("base64");
    expect(result.projectId).toBe(projectId);
    expect(result.keys).toHaveLength(3);
    expect(result.keys).toEqual(
      expect.arrayContaining([
        {
          keyId: cipher.id,
          name: "cipher",
          keyUsage: KmsKeyUsage.ENCRYPT_DECRYPT,
          algorithm: SymmetricKeyAlgorithm.AES_GCM_256,
          privateKey: await materialOf(cipher.id)
        },
        {
          keyId: signer.id,
          name: "signer",
          keyUsage: KmsKeyUsage.SIGN_VERIFY,
          algorithm: AsymmetricKeyAlgorithm.ECC_NIST_P256,
          privateKey: await materialOf(signer.id),
          publicKey: await publicKeyOf(signer.id)
        },
        {
          keyId: kem.id,
          name: kem.name,
          keyUsage: KmsKeyUsage.ENCAPSULATE_DECAPSULATE,
          algorithm: KemAlgorithm.ML_KEM_768,
          privateKey: await materialOf(kem.id),
          publicKey: await publicKeyOf(kem.id)
        }
      ])
    );
  });

  test("should name a key KMS Core returns no material for", async () => {
    // Setup
    const { cmekKeysService, kmsKeyService, newActor, newKey } = buildCmek();
    const [kept, lost] = [await newKey(), await newKey()];
    const getBulkKeyMaterial = kmsKeyService.getBulkKeyMaterial.bind(kmsKeyService);
    kmsKeyService.getBulkKeyMaterial = async (input, options) =>
      (await getBulkKeyMaterial(input, options)).filter(({ kmsId }) => kmsId !== lost.id);

    // Action
    const failure = await failureOf(
      cmekKeysService.bulkExportPrivateKeys({ keyIds: [kept.id, lost.id], actor: newActor(Admin) })
    );

    // Assert
    expect(failure).toEqual(missing(`Key material not found for key ID "${lost.id}"`));
  });

  test("should refuse keys of two projects", async () => {
    // Setup
    const { cmekKeysService, newActor, newKey } = buildCmek();
    const keyIds = [(await newKey()).id, (await newKey({ projectId: randomUUID() })).id];

    // Action
    const failure = await failureOf(cmekKeysService.bulkExportPrivateKeys({ keyIds, actor: newActor(Admin) }));

    // Assert
    expect(failure).toEqual(refusal("All keys must belong to the same project"));
  });

  test("should say which keys it can't find, and when it finds none", async () => {
    // Setup
    const cmek = buildCmek();
    const key = await cmek.newKey();
    const foreign = await cmek.newKey({ orgId: randomUUID() });
    const missingId = randomUUID();
    const actor = cmek.newActor(Admin);
    const exportKeys = (keyIds: string[]) => cmek.cmekKeysService.bulkExportPrivateKeys({ keyIds, actor });

    // Action
    const some = await failureOf(exportKeys([missingId, key.id, foreign.id]));
    const none = await failureOf(exportKeys([missingId, foreign.id]));
    const empty = await failureOf(exportKeys([]));

    // Assert
    expect(some).toEqual(missing(`Keys not found for IDs: ${missingId}, ${foreign.id}`));
    expect(none).toEqual(missing("No keys found for the provided IDs"));
    expect(empty).toEqual(refusal("At least one key ID is required"));
  });

  test("should name a disabled key, before looking at the permission", async () => {
    // Setup
    const { cmekKeysService, newActor, newKey } = buildCmek();
    const keyIds = [(await newKey()).id, (await newKey({ isDisabled: true })).id];

    // Action
    const failure = await failureOf(cmekKeysService.bulkExportPrivateKeys({ keyIds, actor: newActor(NoAccess) }));

    // Assert
    expect(failure).toEqual(refusal(`Key with ID "${keyIds[1]}" is disabled`));
  });

  test("should refuse all when one key can't be exported or the actor may not export", async () => {
    // Setup
    const { cmekKeysService, newActor, newKey } = buildCmek();
    const keyIds = [(await newKey()).id, (await newKey({ isExportable: false })).id];

    // Action
    const refused = await failureOf(cmekKeysService.bulkExportPrivateKeys({ keyIds, actor: newActor(Admin) }));
    const denied = await failureOf(cmekKeysService.bulkExportPrivateKeys({ keyIds, actor: newActor(Member) }));

    // Assert
    expect(refused).toEqual(refusal("You are not allowed to export this key"));
    expect(denied).toMatchObject({ denial: { action: ProjectPermissionCmekActions.ExportPrivateKey } });
  });
});

describe("CmekKeysService.bulkImportKeys", () => {
  test("should import what it can and report every failure by name, logging only the unexpected one", async () => {
    // Setup
    const { cmekKeysService, kmsKeyService, newActor, newKey, projectId } = buildCmek();
    await newKey({ name: "taken" });
    const importKeyMaterial = kmsKeyService.importKeyMaterial.bind(kmsKeyService);
    const fault = new Error("connection reset");
    kmsKeyService.importKeyMaterial = async (input) => {
      if (input.name === "unlucky") throw fault;
      return importKeyMaterial(input);
    };

    // Action
    const result = await cmekKeysService.bulkImportKeys({
      projectId,
      keys: [
        importEntry("good", { isExportable: false, hasDeleteProtection: true }),
        importEntry("taken"),
        importEntry("short", { keyMaterial: Buffer.alloc(5).toString("base64") }),
        importEntry("kem", { keyUsage: KmsKeyUsage.ENCAPSULATE_DECAPSULATE, algorithm: KemAlgorithm.ML_KEM_768 }),
        importEntry("unlucky")
      ],
      actor: newActor(Member)
    });

    // Assert
    const [stored] = await kmsKeyService.findKeys({ projectId, name: "good" });
    expect(result.keys).toEqual([{ id: stored.id, name: "good" }]);
    expect(stored).toMatchObject({ isExportable: false, hasDeleteProtection: true, isReserved: false });
    expect(result.errors).toEqual([
      { name: "taken", message: 'A key with the name "taken" already exists in this project' },
      { name: "short", message: expect.stringContaining("Invalid") as string },
      { name: "kem", message: PQC_REFUSAL },
      { name: "unlucky", message: "Failed to import key" }
    ]);
    expect(logger.error).toHaveBeenCalledExactlyOnceWith(
      { err: fault, projectId, keyName: "unlucky" },
      `bulkImportKeys: unexpected error importing KMS key [projectId=${projectId}] [keyName=unlucky]`
    );
  });

  test("should keep one of two entries with the same name", async () => {
    // Setup
    const { cmekKeysService, kmsKeyService, newActor, projectId } = buildCmek();

    // Action
    const result = await cmekKeysService.bulkImportKeys({
      projectId,
      keys: [importEntry("twin"), importEntry("twin")],
      actor: newActor(Admin)
    });

    // Assert
    expect(result.keys.map((key) => key.name)).toEqual(["twin"]);
    expect(result.errors).toEqual([
      { name: "twin", message: 'A key with the name "twin" already exists in this project' }
    ]);
    expect(await kmsKeyService.findKeys({ projectId })).toHaveLength(1);
  });

  test("should import a post-quantum key on a plan that includes them", async () => {
    // Setup
    const { cmekKeysService, licenseService, newActor, orgId, projectId } = buildCmek();
    licenseService.setPlan(orgId, { kmsPqc: true });

    // Action
    const result = await cmekKeysService.bulkImportKeys({
      projectId,
      keys: [importEntry("kem", { keyUsage: KmsKeyUsage.ENCAPSULATE_DECAPSULATE, algorithm: KemAlgorithm.ML_KEM_768 })],
      actor: newActor(Admin)
    });

    // Assert
    expect(result).toMatchObject({ keys: [{ name: "kem" }], errors: [] });
  });

  test("should refuse an actor who can't create keys and import nothing", async () => {
    // Setup
    const { cmekKeysService, kmsKeyService, newActor, projectId } = buildCmek();

    // Action
    const failure = await failureOf(
      cmekKeysService.bulkImportKeys({
        projectId,
        keys: [
          importEntry("mac", { keyUsage: KmsKeyUsage.GENERATE_VERIFY_MAC, algorithm: HmacAlgorithm.HMAC_SHA_256 })
        ],
        actor: newActor(Viewer)
      })
    );

    // Assert
    expect(failure).toMatchObject({ denial: { action: ProjectPermissionCmekActions.Create } });
    expect(await kmsKeyService.findKeys({ projectId })).toEqual([]);
  });
});
