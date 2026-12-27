import { createHash, randomUUID } from "node:crypto";

import { ProjectMembershipRole } from "@app/db/schemas";
import { TActorContext } from "@app/domains/lib/actor-context";
import { ReadFrom } from "@app/domains/lib/data-access";
import { EntityNotFoundError, PermissionDeniedError, RuleViolationError } from "@app/domains/lib/errors";
import { KmsKeyUsage, TKmsKeyDetails } from "@app/domains/platform/kms-core/ce/module";
import { ProjectPermissionCmekActions } from "@app/domains/platform/projects/ce/module";
import { SymmetricKeyAlgorithm } from "@app/lib/crypto/cipher";
import { HmacAlgorithm } from "@app/lib/crypto/hmac";
import { KemAlgorithm } from "@app/lib/crypto/kem";
import { AsymmetricKeyAlgorithm, SigningAlgorithm } from "@app/lib/crypto/sign";

import { buildCmek } from "../../testing/build-cmek";
import { permissionAllowing } from "../../testing/permission-fixture";

vi.mock("@app/lib/logger", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }
}));

vi.mock("@app/lib/crypto/kem", async (importOriginal) => {
  const { fakeKemService } = await import("../../testing/fake-kem-service");
  return { ...(await importOriginal<object>()), kemService: fakeKemService };
});

type TCmekFixture = ReturnType<typeof buildCmek>;
type TOperation = (service: TCmekFixture["cmekCryptoService"], keyId: string, actor: TActorContext) => Promise<unknown>;

const base64 = (value: string) => Buffer.from(value).toString("base64");
const data = base64("data");
const signing = { signingAlgorithm: SigningAlgorithm.ECDSA_SHA_256, isDigest: false };

const CIPHER_KEY = {
  keyUsage: KmsKeyUsage.ENCRYPT_DECRYPT,
  encryptionAlgorithm: SymmetricKeyAlgorithm.AES_GCM_256
} as const;
const SIGNING_KEY = {
  keyUsage: KmsKeyUsage.SIGN_VERIFY,
  encryptionAlgorithm: AsymmetricKeyAlgorithm.ECC_NIST_P256
} as const;
const MAC_KEY = {
  keyUsage: KmsKeyUsage.GENERATE_VERIFY_MAC,
  encryptionAlgorithm: HmacAlgorithm.HMAC_SHA_256
} as const;
const KEM_KEY = {
  keyUsage: KmsKeyUsage.ENCAPSULATE_DECAPSULATE,
  encryptionAlgorithm: KemAlgorithm.ML_KEM_768
} as const;

const notForKem = (id: string) => `Key with ID '${id}' is not intended for key encapsulation`;

const operations: {
  name: string;
  run: TOperation;
  action: ProjectPermissionCmekActions;
  key: typeof CIPHER_KEY | typeof SIGNING_KEY | typeof MAC_KEY | typeof KEM_KEY;
  // Whether a disabled key is refused before the actor's permission is looked at.
  disabledFirst: boolean;
  wrongUsage: (keyId: string) => string;
}[] = [
  {
    name: "encrypt",
    action: ProjectPermissionCmekActions.Encrypt,
    run: (service, keyId, actor) => service.encrypt({ keyId, plaintext: data, actor }),
    key: CIPHER_KEY,
    disabledFirst: true,
    wrongUsage: () => "Unsupported key type, expected encrypt-decrypt but got sign-verify"
  },
  {
    name: "decrypt",
    action: ProjectPermissionCmekActions.Decrypt,
    run: (service, keyId, actor) => service.decrypt({ keyId, ciphertext: data, actor }),
    key: CIPHER_KEY,
    disabledFirst: true,
    wrongUsage: () => "Unsupported key type, expected encrypt-decrypt but got sign-verify"
  },
  {
    name: "listSigningAlgorithms",
    action: ProjectPermissionCmekActions.Read,
    run: (service, keyId, actor) => service.listSigningAlgorithms({ keyId, actor }),
    key: SIGNING_KEY,
    disabledFirst: true,
    wrongUsage: (id) => `Key with ID '${id}' is not intended for signing`
  },
  {
    name: "sign",
    action: ProjectPermissionCmekActions.Sign,
    run: (service, keyId, actor) => service.sign({ keyId, data, ...signing, actor }),
    key: SIGNING_KEY,
    disabledFirst: true,
    wrongUsage: () => "Unsupported key type, expected sign-verify but got encrypt-decrypt"
  },
  {
    name: "verify",
    action: ProjectPermissionCmekActions.Verify,
    run: (service, keyId, actor) => service.verify({ keyId, data, signature: data, ...signing, actor }),
    key: SIGNING_KEY,
    disabledFirst: true,
    wrongUsage: () => "Unsupported key type, expected sign-verify but got encrypt-decrypt"
  },
  {
    name: "generateMac",
    action: ProjectPermissionCmekActions.GenerateMac,
    run: (service, keyId, actor) => service.generateMac({ keyId, data, actor }),
    key: MAC_KEY,
    disabledFirst: true,
    wrongUsage: (id) => `Key with ID '${id}' is not intended for MAC generation`
  },
  {
    name: "verifyMac",
    action: ProjectPermissionCmekActions.VerifyMac,
    run: (service, keyId, actor) => service.verifyMac({ keyId, data, mac: data, actor }),
    key: MAC_KEY,
    disabledFirst: true,
    wrongUsage: (id) => `Key with ID '${id}' is not intended for MAC verification`
  },
  {
    name: "encapsulate",
    action: ProjectPermissionCmekActions.Encapsulate,
    run: (service, keyId, actor) => service.encapsulate({ keyId, actor }),
    key: KEM_KEY,
    disabledFirst: false,
    wrongUsage: notForKem
  },
  {
    name: "decapsulate",
    action: ProjectPermissionCmekActions.Decapsulate,
    run: (service, keyId, actor) => service.decapsulate({ keyId, ciphertext: data, actor }),
    key: KEM_KEY,
    disabledFirst: false,
    wrongUsage: notForKem
  },
  {
    name: "wrapKey",
    action: ProjectPermissionCmekActions.Encapsulate,
    run: (service, keyId, actor) => service.wrapKey({ keyId, plaintext: data, actor }),
    key: KEM_KEY,
    disabledFirst: false,
    wrongUsage: notForKem
  },
  {
    name: "unwrapKey",
    action: ProjectPermissionCmekActions.Decapsulate,
    run: (service, keyId, actor) => service.unwrapKey({ keyId, wrappedKey: data, actor }),
    key: KEM_KEY,
    disabledFirst: false,
    wrongUsage: notForKem
  }
];

const failureOf = (promise: Promise<unknown>) =>
  promise.then(
    () => {
      throw new Error("Expected a refusal");
    },
    (err: Error) => err
  );

const { Admin, NoAccess, KmsCryptographicOperator } = ProjectMembershipRole;

describe("CmekCryptoService refusals", () => {
  describe.each(operations)("$name", ({ run, action, key: ownKey, disabledFirst, wrongUsage }) => {
    test("should answer a missing key and another org's key with the same 404", async () => {
      // Setup
      const cmek = buildCmek();
      const key = await cmek.newKey(ownKey);
      const missingId = randomUUID();

      // Action
      const missing = await failureOf(run(cmek.cmekCryptoService, missingId, cmek.newActor(Admin)));
      const foreign = await failureOf(
        run(cmek.cmekCryptoService, key.id, cmek.newActor(Admin, { orgId: randomUUID() }))
      );

      // Assert
      expect(missing).toEqual(new EntityNotFoundError({ message: `Key with ID "${missingId}" not found` }));
      expect(foreign).toEqual(new EntityNotFoundError({ message: `Key with ID "${key.id}" not found` }));
    });

    test("should refuse a key of no project before anything else about it", async () => {
      // Setup
      const cmek = buildCmek();
      const key = await cmek.newKey({ ...ownKey, projectId: undefined, isDisabled: true });

      // Action
      const failure = await failureOf(run(cmek.cmekCryptoService, key.id, cmek.newActor()));

      // Assert
      expect(failure).toEqual(new RuleViolationError({ message: "Key is not customer managed" }));
    });

    test("should refuse an actor whose role doesn't allow it, and one outside the project", async () => {
      // Setup
      const cmek = buildCmek();
      const key = await cmek.newKey(ownKey);

      // Action
      const denied = await failureOf(run(cmek.cmekCryptoService, key.id, cmek.newActor(NoAccess)));
      const outsider = await failureOf(run(cmek.cmekCryptoService, key.id, cmek.newActor()));

      // Assert
      expect(denied).toMatchObject({ name: "PermissionDenied", denial: { action } });
      expect(outsider).toBeInstanceOf(PermissionDeniedError);
    });

    test("should refuse a disabled key to an actor allowed to use it", async () => {
      // Setup
      const cmek = buildCmek();
      const key = await cmek.newKey({ ...ownKey, isDisabled: true });

      // Action
      const failure = await failureOf(run(cmek.cmekCryptoService, key.id, cmek.newActor(KmsCryptographicOperator)));

      // Assert
      expect(failure).toEqual(new RuleViolationError({ message: "Key is disabled" }));
    });

    test(`should check ${disabledFirst ? "that the key is enabled before the permission" : "the permission before that the key is enabled"}`, async () => {
      // Setup
      const cmek = buildCmek();
      const key = await cmek.newKey({ ...ownKey, isDisabled: true });

      // Action
      const failure = await failureOf(run(cmek.cmekCryptoService, key.id, cmek.newActor(NoAccess)));

      // Assert
      expect(failure.message === "Key is disabled").toBe(disabledFirst);
      expect(failure instanceof PermissionDeniedError).toBe(!disabledFirst);
    });

    test("should say a key is disabled before saying it is of another use", async () => {
      // Setup
      const cmek = buildCmek();
      const otherUse = ownKey === SIGNING_KEY ? CIPHER_KEY : SIGNING_KEY;
      const key = await cmek.newKey({ ...otherUse, isDisabled: true });

      // Action
      const failure = await failureOf(run(cmek.cmekCryptoService, key.id, cmek.newActor(Admin)));

      // Assert
      expect(failure).toEqual(new RuleViolationError({ message: "Key is disabled" }));
    });

    test("should refuse a key of another use, after the permission", async () => {
      // Setup
      const cmek = buildCmek();
      const key = await cmek.newKey(ownKey === SIGNING_KEY ? CIPHER_KEY : SIGNING_KEY);

      // Action
      const allowed = await failureOf(run(cmek.cmekCryptoService, key.id, cmek.newActor(Admin)));
      const denied = await failureOf(run(cmek.cmekCryptoService, key.id, cmek.newActor(NoAccess)));

      // Assert
      expect(allowed).toEqual(new RuleViolationError({ message: wrongUsage(key.id) }));
      expect(denied).toBeInstanceOf(PermissionDeniedError);
    });
  });

  test("should call a reserved key not customer managed to encrypt and decrypt, and missing to the rest", async () => {
    // Setup
    const cmek = buildCmek();
    const key = await cmek.newKey({ isReserved: true });
    const actor = cmek.newActor(Admin);

    // Action
    const refused = await Promise.all(
      operations.map(async ({ name, run }) => [
        name,
        (await failureOf(run(cmek.cmekCryptoService, key.id, actor))).message
      ])
    );

    // Assert
    const notFound = `Key with ID "${key.id}" not found`;
    expect(Object.fromEntries(refused)).toEqual({
      ...Object.fromEntries(operations.map(({ name }) => [name, notFound])),
      encrypt: "Key is not customer managed",
      decrypt: "Key is not customer managed"
    });
  });
});

describe("CmekCryptoService reads", () => {
  test("should look the key up on the primary only for the key encapsulation operations", async () => {
    // Setup
    const cmek = buildCmek();
    const lookup = vi.spyOn(cmek.kmsKeyService, "findKeyById");
    const missingId = randomUUID();
    const actor = cmek.newActor(Admin);

    // Action
    const onPrimary: string[] = [];
    for (const { name, run } of operations) {
      lookup.mockClear();
      // eslint-disable-next-line no-await-in-loop
      await failureOf(run(cmek.cmekCryptoService, missingId, actor));
      if (lookup.mock.calls[0][1]?.readFrom === ReadFrom.Primary) onPrimary.push(name);
    }

    // Assert
    expect(onPrimary).toEqual(["encapsulate", "decapsulate", "wrapKey", "unwrapKey"]);
  });
});

describe("CmekCryptoService operations", () => {
  const setup = async (key: Parameters<TCmekFixture["newKey"]>[0]) => {
    const cmek = buildCmek();
    const created: TKmsKeyDetails = await cmek.newKey(key);
    return {
      service: cmek.cmekCryptoService,
      cmek,
      key: created,
      input: { keyId: created.id, actor: cmek.newActor(KmsCryptographicOperator) }
    };
  };

  test("should decrypt what it encrypted, also after a rotation", async () => {
    // Setup
    const { service, cmek, key, input } = await setup(CIPHER_KEY);
    const { ciphertext, projectId } = await service.encrypt({ ...input, plaintext: data });
    await cmek.kmsKeyService.rotateKmsKey(key.id);

    // Action
    const decrypted = await service.decrypt({ ...input, ciphertext });

    // Assert
    expect(projectId).toBe(cmek.projectId);
    expect(decrypted).toEqual({ plaintext: data, projectId: cmek.projectId });
  });

  test("should refuse a ciphertext the key can't decrypt as a bad request", async () => {
    // Setup
    const { service, cmek, input } = await setup(CIPHER_KEY);
    const other = await cmek.newKey(CIPHER_KEY);
    const { ciphertext } = await service.encrypt({ ...input, keyId: other.id, plaintext: data });

    // Action
    const failure = await failureOf(service.decrypt({ ...input, ciphertext }));

    // Assert
    expect(failure).toEqual(
      new RuleViolationError({
        message:
          "The ciphertext could not be decrypted with this key. Check that it was encrypted with this key and has not been modified."
      })
    );
  });

  test("should pass on any other decryption failure", async () => {
    // Setup
    const { service, cmek, input } = await setup(CIPHER_KEY);
    const fault = new Error("database down");
    cmek.kmsKeyService.decryptWithKmsKey = async () => async () => {
      throw fault;
    };

    // Action
    const failure = await failureOf(service.decrypt({ ...input, ciphertext: data }));

    // Assert
    expect(failure).toBe(fault);
  });

  test("should list signing algorithms to an actor who may sign or verify, and not to one who may encapsulate", async () => {
    // Setup
    const { service, cmek, input } = await setup(SIGNING_KEY);
    const listAs = (action: ProjectPermissionCmekActions) => {
      cmek.kmsPermissionService.getKmsPermission = async () => permissionAllowing(action);
      return service.listSigningAlgorithms(input);
    };

    // Action
    const listed = [await listAs(ProjectPermissionCmekActions.Sign), await listAs(ProjectPermissionCmekActions.Verify)];
    const refused = [
      await failureOf(listAs(ProjectPermissionCmekActions.Encapsulate)),
      await failureOf(listAs(ProjectPermissionCmekActions.Decapsulate))
    ];

    // Assert
    listed.forEach(({ signingAlgorithms }) => expect(signingAlgorithms).toHaveLength(3));
    refused.forEach((failure) =>
      expect(failure).toMatchObject({ denial: { action: ProjectPermissionCmekActions.Read } })
    );
  });

  test("should sign and verify a digest as it would the data it was made from", async () => {
    // Setup
    const { service, input } = await setup(SIGNING_KEY);
    const digest = createHash("sha256").update(Buffer.from(data, "base64")).digest("base64");
    const { signingAlgorithm } = signing;

    // Action
    const ofDigest = await service.sign({ ...input, data: digest, signingAlgorithm, isDigest: true });
    const ofData = await service.sign({ ...input, data, signingAlgorithm, isDigest: false });
    const verified = [
      await service.verify({ ...input, data, signature: ofDigest.signature, signingAlgorithm, isDigest: false }),
      await service.verify({ ...input, data: digest, signature: ofData.signature, signingAlgorithm, isDigest: true }),
      await service.verify({ ...input, data: digest, signature: ofData.signature, signingAlgorithm, isDigest: false })
    ];

    // Assert
    expect(verified.map(({ signatureValid }) => signatureValid)).toEqual([true, true, false]);
  });

  test("should let an actor who may only use the key list its signing algorithms", async () => {
    // Setup
    const { service, cmek, input } = await setup(SIGNING_KEY);

    // Action
    const listed = await service.listSigningAlgorithms(input);

    // Assert
    expect(listed).toEqual({
      signingAlgorithms: [
        SigningAlgorithm.ECDSA_SHA_512,
        SigningAlgorithm.ECDSA_SHA_384,
        SigningAlgorithm.ECDSA_SHA_256
      ],
      projectId: cmek.projectId
    });
  });

  test("should verify its own signature and not one over other data", async () => {
    // Setup
    const { service, cmek, key, input } = await setup(SIGNING_KEY);
    const signed = await service.sign({ ...input, data, ...signing });

    // Action
    const valid = await service.verify({ ...input, data, signature: signed.signature, ...signing });
    const invalid = await service.verify({ ...input, data: base64("other"), signature: signed.signature, ...signing });

    // Assert
    const about = { keyId: key.id, projectId: cmek.projectId, signingAlgorithm: SigningAlgorithm.ECDSA_SHA_256 };
    expect(signed).toEqual({ signature: expect.any(String) as string, ...about });
    expect(valid).toEqual({ signatureValid: true, ...about });
    expect(invalid).toEqual({ signatureValid: false, ...about });
  });

  test("should verify its own MAC and not one over other data", async () => {
    // Setup
    const { service, cmek, key, input } = await setup(MAC_KEY);
    const generated = await service.generateMac({ ...input, data });

    // Action
    const valid = await service.verifyMac({ ...input, data, mac: generated.mac });
    const invalid = await service.verifyMac({ ...input, data: base64("other"), mac: generated.mac });

    // Assert
    const about = { keyId: key.id, projectId: cmek.projectId, macAlgorithm: HmacAlgorithm.HMAC_SHA_256 };
    expect(generated).toEqual({ mac: expect.any(String) as string, ...about });
    expect(valid).toEqual({ macValid: true, ...about });
    expect(invalid).toEqual({ macValid: false, ...about });
  });

  test("should decapsulate the secret it encapsulated and unwrap the key it wrapped", async () => {
    // Setup
    const { service, cmek, key, input } = await setup(KEM_KEY);
    const encapsulated = await service.encapsulate(input);
    const wrapped = await service.wrapKey({ ...input, plaintext: data });

    // Action
    const decapsulated = await service.decapsulate({ ...input, ciphertext: encapsulated.ciphertext });
    const unwrapped = await service.unwrapKey({ ...input, wrappedKey: wrapped.wrappedKey });

    // Assert
    const about = {
      keyId: key.id,
      keyName: key.name,
      projectId: cmek.projectId,
      kemAlgorithm: KemAlgorithm.ML_KEM_768
    };
    expect(decapsulated).toEqual({ sharedSecret: encapsulated.sharedSecret, ...about });
    expect(unwrapped).toEqual({ plaintext: data, ...about });
  });

  test("should pass on any other unwrapping failure", async () => {
    // Setup
    const { service, cmek, input } = await setup(KEM_KEY);
    const fault = new Error("openssl crashed");
    cmek.kmsKeyService.unwrapKeyWithKmsKey = async () => async () => {
      throw fault;
    };

    // Action
    const failure = await failureOf(service.unwrapKey({ ...input, wrappedKey: data }));

    // Assert
    expect(failure).toBe(fault);
  });

  test("should refuse a wrapped key it can't unwrap as a bad request", async () => {
    // Setup
    const { service, cmek, input } = await setup(KEM_KEY);
    const other = await cmek.newKey(KEM_KEY);
    const { wrappedKey } = await service.wrapKey({ ...input, keyId: other.id, plaintext: data });

    // Action
    const failure = await failureOf(service.unwrapKey({ ...input, wrappedKey }));

    // Assert
    expect(failure).toEqual(
      new RuleViolationError({
        message:
          "The wrapped key could not be unwrapped with this key. Check that it was wrapped with this key and has not been modified."
      })
    );
  });
});
