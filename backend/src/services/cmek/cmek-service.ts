import { TKmsPermissionService } from "@app/domains/kms/kms/ce/module";
import type { TActorContext } from "@app/domains/lib/actor-context";
import { DomainError } from "@app/domains/lib/errors";
import {
  KmsCiphertextUndecryptableError,
  KmsKeyOrderBy,
  KmsKeyUsage,
  KmsWrappedKeyInvalidError,
  ReadFrom,
  TKmsKeyDetails,
  TKmsKeyService
} from "@app/domains/platform/kms-core/ce/module";
import { PlanFeature, TLicenseService } from "@app/domains/platform/license/ce/module";
import {
  ProjectPermissionCmekActions,
  ProjectPermissionSub,
  ProjectPermission
} from "@app/domains/platform/projects/ce/module";
import { KeyStorePrefixes, KeyStoreTtls, TKeyStoreFactory } from "@app/keystore/keystore";
import { isKemAlgorithm, KemAlgorithm, kemService } from "@app/lib/crypto/kem";
import {
  AsymmetricKeyAlgorithm,
  getSigningAlgorithmsForKeyAlgorithm,
  isPqcKeyAlgorithm,
  publicKeyToJwk,
  signingService,
  TPublicJwk
} from "@app/lib/crypto/sign";
import { DatabaseErrorCode } from "@app/lib/error-codes";
import { BadRequestError, DatabaseError, NotFoundError } from "@app/lib/errors";
import { logger } from "@app/lib/logger";
import { canPublishCmekPublicKey, getCmekJwkKid } from "@app/services/cmek/cmek-fns";
import {
  TCmekBulkGetPrivateKeysDTO,
  TCmekBulkImportKeysDTO,
  TCmekBulkImportKeysResult,
  TCmekDecapsulateDTO,
  TCmekDecryptDTO,
  TCmekEncapsulateDTO,
  TCmekEncryptDTO,
  TCmekGenerateMacDTO,
  TCmekGetPrivateKeyDTO,
  TCmekGetPublicKeyDTO,
  TCmekListSigningAlgorithmsDTO,
  TCmekSignDTO,
  TCmekUnwrapKeyDTO,
  TCmekVerifyDTO,
  TCmekVerifyMacDTO,
  TCmekWrapKeyDTO,
  TCreateCmekDTO,
  TListCmeksByProjectIdDTO,
  TUpdabteCmekByIdDTO
} from "@app/services/cmek/cmek-types";

type TCmekServiceFactoryDep = {
  kmsKeyService: TKmsKeyService;
  kmsPermissionService: TKmsPermissionService;
  licenseService: TLicenseService;
  keyStore: Pick<TKeyStoreFactory, "getItem" | "setItemWithExpiry" | "deleteItem">;
};

export type TCmekServiceFactory = ReturnType<typeof cmekServiceFactory>;

// A CMEK is a non-reserved project key with internal material.
const toCmek = ({ isExternal, ...key }: TKmsKeyDetails) => ({
  ...key,
  encryptionAlgorithm: key.encryptionAlgorithm as string,
  version: key.version as number
});

const isCmek = (key: TKmsKeyDetails | undefined): key is TKmsKeyDetails =>
  Boolean(key && !key.isReserved && !key.isExternal);

const isPqcKmsAlgorithm = (algorithm: string) => isPqcKeyAlgorithm(algorithm) || isKemAlgorithm(algorithm);

export const cmekServiceFactory = ({
  kmsKeyService,
  kmsPermissionService,
  licenseService,
  keyStore
}: TCmekServiceFactoryDep) => {
  const $findCmekById = async (keyId: string, options?: { readFrom?: ReadFrom }) => {
    const key = await kmsKeyService.findKeyById(keyId, options);
    return isCmek(key) ? toCmek(key) : undefined;
  };

  const $findCmekByName = async (name: string, projectId: string) => {
    const [key] = await kmsKeyService.findKeys({ name, projectId, isReserved: false });
    return isCmek(key) ? toCmek(key) : undefined;
  };

  const $assertCanPublishPublicKey = (key: { name: string; keyUsage: string; encryptionAlgorithm: string }) => {
    if (!canPublishCmekPublicKey(key)) {
      throw new BadRequestError({
        message: `Key '${key.name}' can't publish its public key. Only sign-verify keys using RSA, ECC or ED25519 can be published.`
      });
    }
  };

  // The cache expires within a minute anyway, so a failed clear must not fail a change that already committed
  const $clearCachedPublicJwks = (keyId: string) =>
    keyStore.deleteItem(KeyStorePrefixes.CmekPublicJwks(keyId)).catch((err) => {
      logger.warn(err, `Failed to clear the cached public JWKS for KMS key [keyId=${keyId}]`);
    });

  // A public key is not secret, and verifying outside Infisical needs it, so anyone who may sign or verify with the
  // key can read it and its signing algorithms without being able to list or look up the project's keys.
  const $throwUnlessCanReadPublicKeyInfo = (permission: ProjectPermission, keyUsage: KmsKeyUsage) => {
    const allowedActions =
      keyUsage === KmsKeyUsage.ENCAPSULATE_DECAPSULATE
        ? [
            ProjectPermissionCmekActions.Read,
            ProjectPermissionCmekActions.Encapsulate,
            ProjectPermissionCmekActions.Decapsulate
          ]
        : [ProjectPermissionCmekActions.Read, ProjectPermissionCmekActions.Sign, ProjectPermissionCmekActions.Verify];

    const canReadPublicKeyInfo = allowedActions.some((action) =>
      permission.can({ action, subject: ProjectPermissionSub.Cmek })
    );

    if (!canReadPublicKeyInfo) {
      permission.assert({ action: ProjectPermissionCmekActions.Read, subject: ProjectPermissionSub.Cmek });
    }
  };

  const createCmek = async ({ projectId, ...dto }: TCreateCmekDTO, actor: TActorContext) => {
    const permission = await kmsPermissionService.getKmsPermission({ actor, projectId });
    permission.assert({ action: ProjectPermissionCmekActions.Create, subject: ProjectPermissionSub.Cmek });

    if (dto.isPublicKeyPublished) {
      permission.assert({
        action: ProjectPermissionCmekActions.PublishPublicKey,
        subject: ProjectPermissionSub.Cmek
      });
      $assertCanPublishPublicKey({ ...dto, encryptionAlgorithm: dto.encryptionAlgorithm as string });
    }

    if (isPqcKmsAlgorithm(dto.encryptionAlgorithm as string)) {
      const plan = await licenseService.getPlan(dto.orgId);
      if (!plan.has(PlanFeature.KmsPqc)) {
        throw new BadRequestError({
          message:
            "Your license does not include PQC algorithms. Please upgrade to the Enterprise plan to use a PQC algorithm."
        });
      }
    }

    try {
      const cmek = await kmsKeyService.generateKmsKey({
        ...dto,
        projectId,
        isReserved: false
      });

      return {
        ...cmek,
        version: 1,
        encryptionAlgorithm: dto.encryptionAlgorithm
      };
    } catch (err) {
      if (err instanceof DatabaseError && (err.error as { code: string })?.code === DatabaseErrorCode.UniqueViolation) {
        throw new BadRequestError({
          message: `A KMS key with the name "${dto.name}" already exists for the project with ID "${projectId}"`
        });
      }

      throw err;
    }
  };

  const updateCmekById = async ({ keyId, ...data }: TUpdabteCmekByIdDTO, actor: TActorContext) => {
    const key = await $findCmekById(keyId);

    if (!key || key.orgId !== actor.org.id) throw new NotFoundError({ message: `Key with ID ${keyId} not found` });

    if (!key.projectId || key.isReserved) throw new BadRequestError({ message: "Key is not customer managed" });

    const permission = await kmsPermissionService.getKmsPermission({ actor, projectId: key.projectId });

    permission.assert({ action: ProjectPermissionCmekActions.Edit, subject: ProjectPermissionSub.Cmek });

    if (data.isPublicKeyPublished !== undefined) {
      permission.assert({
        action: ProjectPermissionCmekActions.PublishPublicKey,
        subject: ProjectPermissionSub.Cmek
      });

      if (data.isPublicKeyPublished) $assertCanPublishPublicKey(key);
    }

    try {
      const cmek = await kmsKeyService.updateKeyAttributes(keyId, data);

      await $clearCachedPublicJwks(keyId);

      return {
        ...cmek,
        version: key.version,
        encryptionAlgorithm: key.encryptionAlgorithm
      };
    } catch (err) {
      if (err instanceof DatabaseError && (err.error as { code: string })?.code === DatabaseErrorCode.UniqueViolation) {
        throw new BadRequestError({
          message: `A KMS key with the name "${data.name!}" already exists for the project with ID "${key.projectId}"`
        });
      }

      throw err;
    }
  };

  const rotateCmekById = async (keyId: string, actor: TActorContext) => {
    const key = await $findCmekById(keyId);

    if (!key || key.orgId !== actor.org.id) throw new NotFoundError({ message: `Key with ID ${keyId} not found` });

    if (!key.projectId || key.isReserved) throw new BadRequestError({ message: "Key is not customer managed" });

    if (key.isDisabled) throw new BadRequestError({ message: "Key is disabled" });

    const permission = await kmsPermissionService.getKmsPermission({ actor, projectId: key.projectId });

    permission.assert({ action: ProjectPermissionCmekActions.Rotate, subject: ProjectPermissionSub.Cmek });

    const { version } = await kmsKeyService.rotateKmsKey(keyId);

    return {
      ...key,
      version
    };
  };

  const deleteCmekById = async (keyId: string, actor: TActorContext) => {
    const key = await $findCmekById(keyId);

    if (!key || key.orgId !== actor.org.id) throw new NotFoundError({ message: `Key with ID ${keyId} not found` });

    if (!key.projectId || key.isReserved) throw new BadRequestError({ message: "Key is not customer managed" });

    const permission = await kmsPermissionService.getKmsPermission({ actor, projectId: key.projectId });

    permission.assert({ action: ProjectPermissionCmekActions.Delete, subject: ProjectPermissionSub.Cmek });

    const deletedKey = await kmsKeyService.deleteKey(keyId);

    if (!deletedKey) {
      throw new BadRequestError({
        message: `Key with ID ${keyId} has delete protection enabled. Disable delete protection on the key before deleting it.`
      });
    }

    await $clearCachedPublicJwks(keyId);

    return key;
  };

  // Cached so anonymous fetches don't each decrypt the key. Changes made through this service clear it
  const getPublicJwks = async (keyId: string): Promise<{ keys: TPublicJwk[] }> => {
    const cacheKey = KeyStorePrefixes.CmekPublicJwks(keyId);
    const cached = await keyStore.getItem(cacheKey);
    if (cached) return JSON.parse(cached) as { keys: TPublicJwk[] };

    // Unpublished, disabled and missing keys all read as missing, so outsiders can't tell them apart
    const published = await kmsKeyService.findPublishedKeyById(keyId);
    const key = isCmek(published) ? toCmek(published) : undefined;
    if (!key || key.isDisabled || !canPublishCmekPublicKey(key)) {
      throw new NotFoundError({ message: `KMS key with ID '${keyId}' not found` });
    }

    // Read on the primary, or a lagging replica could serve and re-cache a key that was just unpublished or disabled
    const publicKey = await kmsKeyService.getPublicKey({ kmsId: keyId }, { readFrom: ReadFrom.Primary });
    const jwks = {
      keys: [
        publicKeyToJwk({
          publicKey,
          keyAlgorithm: key.encryptionAlgorithm as AsymmetricKeyAlgorithm,
          kid: getCmekJwkKid(key.id, key.version)
        })
      ]
    };

    await keyStore.setItemWithExpiry(cacheKey, KeyStoreTtls.CmekPublicJwksInSeconds, JSON.stringify(jwks));

    return jwks;
  };

  const listCmeksByProjectId = async ({ projectId, ...filters }: TListCmeksByProjectIdDTO, actor: TActorContext) => {
    const permission = await kmsPermissionService.getKmsPermission({ actor, projectId });

    permission.assert({ action: ProjectPermissionCmekActions.Read, subject: ProjectPermissionSub.Cmek });

    const { keys, totalCount } = await kmsKeyService.listProjectKeys({
      projectId,
      ...filters,
      orderBy: filters.orderBy as unknown as KmsKeyOrderBy | undefined
    });

    return { cmeks: keys.map(toCmek), totalCount };
  };

  const findCmekById = async (keyId: string, actor: TActorContext) => {
    const key = await $findCmekById(keyId);

    if (!key || key.orgId !== actor.org.id) throw new NotFoundError({ message: `Key with ID "${keyId}" not found` });

    if (!key.projectId || key.isReserved) throw new BadRequestError({ message: "Key is not customer managed" });

    const permission = await kmsPermissionService.getKmsPermission({ actor, projectId: key.projectId });

    permission.assert({ action: ProjectPermissionCmekActions.Read, subject: ProjectPermissionSub.Cmek });

    return key;
  };

  const findCmekByName = async (keyName: string, projectId: string, actor: TActorContext) => {
    const key = await $findCmekByName(keyName, projectId);

    if (!key || key.orgId !== actor.org.id)
      throw new NotFoundError({ message: `Key with name "${keyName}" not found for project with ID "${projectId}"` });

    if (!key.projectId || key.isReserved) throw new BadRequestError({ message: "Key is not customer managed" });

    const permission = await kmsPermissionService.getKmsPermission({ actor, projectId: key.projectId });

    permission.assert({ action: ProjectPermissionCmekActions.Read, subject: ProjectPermissionSub.Cmek });

    return key;
  };

  const cmekEncrypt = async ({ keyId, plaintext }: TCmekEncryptDTO, actor: TActorContext) => {
    const key = await kmsKeyService.findKeyById(keyId);

    if (!key || key.orgId !== actor.org.id) throw new NotFoundError({ message: `Key with ID "${keyId}" not found` });

    if (!key.projectId || key.isReserved) throw new BadRequestError({ message: "Key is not customer managed" });

    if (key.isDisabled) throw new BadRequestError({ message: "Key is disabled" });

    const permission = await kmsPermissionService.getKmsPermission({ actor, projectId: key.projectId });

    permission.assert({ action: ProjectPermissionCmekActions.Encrypt, subject: ProjectPermissionSub.Cmek });

    const encrypt = await kmsKeyService.encryptWithKmsKey({ kmsId: keyId });

    const { cipherTextBlob } = await encrypt({ plainText: Buffer.from(plaintext, "base64") });

    return {
      ciphertext: cipherTextBlob.toString("base64"),
      projectId: key.projectId
    };
  };

  const listSigningAlgorithms = async ({ keyId }: TCmekListSigningAlgorithmsDTO, actor: TActorContext) => {
    const key = await $findCmekById(keyId);

    if (!key || key.orgId !== actor.org.id) throw new NotFoundError({ message: `Key with ID "${keyId}" not found` });
    if (!key.projectId || key.isReserved) throw new BadRequestError({ message: "Key is not customer managed" });
    if (key.isDisabled) throw new BadRequestError({ message: "Key is disabled" });

    const permission = await kmsPermissionService.getKmsPermission({ actor, projectId: key.projectId });

    $throwUnlessCanReadPublicKeyInfo(permission, KmsKeyUsage.SIGN_VERIFY);

    if (key.keyUsage !== KmsKeyUsage.SIGN_VERIFY) {
      throw new BadRequestError({ message: `Key with ID '${keyId}' is not intended for signing` });
    }

    const signingAlgorithms = getSigningAlgorithmsForKeyAlgorithm(key.encryptionAlgorithm as AsymmetricKeyAlgorithm);
    if (signingAlgorithms.length === 0) {
      throw new BadRequestError({ message: `Unsupported encryption algorithm: ${key.encryptionAlgorithm}` });
    }

    return { signingAlgorithms, projectId: key.projectId };
  };

  const getPublicKey = async ({ keyId }: TCmekGetPublicKeyDTO, actor: TActorContext) => {
    const key = await $findCmekById(keyId, { readFrom: ReadFrom.Primary });

    if (!key || key.orgId !== actor.org.id) throw new NotFoundError({ message: `Key with ID "${keyId}" not found` });
    if (!key.projectId || key.isReserved) throw new BadRequestError({ message: "Key is not customer managed" });

    const permission = await kmsPermissionService.getKmsPermission({ actor, projectId: key.projectId });

    $throwUnlessCanReadPublicKeyInfo(permission, key.keyUsage as KmsKeyUsage);

    if (key.isDisabled) throw new BadRequestError({ message: "Key is disabled" });

    const publicKey = await kmsKeyService.getPublicKey({ kmsId: keyId }, { readFrom: ReadFrom.Primary });
    return { publicKey: publicKey.toString("base64"), projectId: key.projectId, keyName: key.name };
  };

  const getPrivateKey = async ({ keyId }: TCmekGetPrivateKeyDTO, actor: TActorContext) => {
    const key = await $findCmekById(keyId, { readFrom: ReadFrom.Primary });

    if (!key || key.orgId !== actor.org.id) throw new NotFoundError({ message: `Key with ID "${keyId}" not found` });
    if (!key.projectId || key.isReserved) throw new BadRequestError({ message: "Key is not customer managed" });
    if (key.isDisabled) throw new BadRequestError({ message: "Key is disabled" });

    const permission = await kmsPermissionService.getKmsPermission({ actor, projectId: key.projectId });

    permission.assert({ action: ProjectPermissionCmekActions.ExportPrivateKey, subject: ProjectPermissionSub.Cmek });

    if (!key.isExportable) throw new BadRequestError({ message: "You are not allowed to export this key" });

    const keyMaterial = await kmsKeyService.getKeyMaterial({ kmsId: keyId }, { readFrom: ReadFrom.Primary });

    return {
      privateKey: keyMaterial.toString("base64"),
      projectId: key.projectId,
      keyName: key.name
    };
  };

  const bulkGetPrivateKeys = async ({ keyIds }: TCmekBulkGetPrivateKeysDTO, actor: TActorContext) => {
    if (keyIds.length === 0) throw new BadRequestError({ message: "At least one key ID is required" });

    const uniqueKeyIds = [...new Set(keyIds)];
    const keys = (
      await kmsKeyService.findKeys({ ids: uniqueKeyIds, isReserved: false }, { readFrom: ReadFrom.Primary })
    )
      .filter(isCmek)
      .map(toCmek)
      .filter((key) => key.orgId === actor.org.id);

    if (keys.length === 0) throw new NotFoundError({ message: "No keys found for the provided IDs" });

    if (keys.length !== uniqueKeyIds.length) {
      const foundIds = new Set(keys.map((k) => k.id));
      const missingIds = uniqueKeyIds.filter((id) => !foundIds.has(id));
      throw new NotFoundError({ message: `Keys not found for IDs: ${missingIds.join(", ")}` });
    }

    const projectIds = new Set<string>();
    for (const key of keys) {
      if (!key.projectId || key.isReserved)
        throw new BadRequestError({ message: `Key with ID "${key.id}" is not customer managed` });
      if (key.isDisabled) throw new BadRequestError({ message: `Key with ID "${key.id}" is disabled` });
      projectIds.add(key.projectId);
    }

    if (projectIds.size > 1) throw new BadRequestError({ message: "All keys must belong to the same project" });

    const projectId = keys[0].projectId!;

    const permission = await kmsPermissionService.getKmsPermission({ actor, projectId });

    permission.assert({ action: ProjectPermissionCmekActions.ExportPrivateKey, subject: ProjectPermissionSub.Cmek });

    for (const key of keys) {
      if (!key.isExportable) throw new BadRequestError({ message: "You are not allowed to export this key" });
    }

    const bulkMaterials = await kmsKeyService.getBulkKeyMaterial(
      { kmsIds: keys.map((k) => k.id) },
      { readFrom: ReadFrom.Primary }
    );

    const materialByKmsId = new Map(bulkMaterials.map((m) => [m.kmsId, m]));
    const asymmetricAlgorithms = new Set<string>(Object.values(AsymmetricKeyAlgorithm));

    const result = await Promise.all(
      keys.map(async (key) => {
        const materialEntry = materialByKmsId.get(key.id);

        if (!materialEntry) {
          throw new NotFoundError({ message: `Key material not found for key ID "${key.id}"` });
        }

        let publicKey: string | undefined;
        if (asymmetricAlgorithms.has(key.encryptionAlgorithm)) {
          const pubKeyBuffer = await signingService(
            key.encryptionAlgorithm as AsymmetricKeyAlgorithm
          ).getPublicKeyFromPrivateKey(materialEntry.keyMaterial);
          publicKey = pubKeyBuffer.toString("base64");
        } else if (isKemAlgorithm(key.encryptionAlgorithm)) {
          const pubKeyBuffer = await kemService(key.encryptionAlgorithm).getPublicKeyFromPrivateKey(
            materialEntry.keyMaterial
          );
          publicKey = pubKeyBuffer.toString("base64");
        }

        return {
          keyId: key.id,
          name: key.name,
          keyUsage: key.keyUsage,
          algorithm: key.encryptionAlgorithm,
          privateKey: materialEntry.keyMaterial.toString("base64"),
          ...(publicKey ? { publicKey } : {})
        };
      })
    );

    return { keys: result, projectId };
  };

  const cmekSign = async ({ keyId, data, signingAlgorithm, isDigest }: TCmekSignDTO, actor: TActorContext) => {
    const key = await $findCmekById(keyId);

    if (!key || key.orgId !== actor.org.id) throw new NotFoundError({ message: `Key with ID "${keyId}" not found` });

    if (!key.projectId || key.isReserved) throw new BadRequestError({ message: "Key is not customer managed" });

    if (key.isDisabled) throw new BadRequestError({ message: "Key is disabled" });

    const permission = await kmsPermissionService.getKmsPermission({ actor, projectId: key.projectId });

    permission.assert({ action: ProjectPermissionCmekActions.Sign, subject: ProjectPermissionSub.Cmek });

    const sign = await kmsKeyService.signWithKmsKey({ kmsId: keyId });

    const { signature, algorithm } = await sign({ data: Buffer.from(data, "base64"), signingAlgorithm, isDigest });

    return {
      signature: signature.toString("base64"),
      keyId: key.id,
      projectId: key.projectId,
      signingAlgorithm: algorithm
    };
  };

  const cmekVerify = async (
    { keyId, data, signature, signingAlgorithm, isDigest }: TCmekVerifyDTO,
    actor: TActorContext
  ) => {
    const key = await $findCmekById(keyId);

    if (!key || key.orgId !== actor.org.id) throw new NotFoundError({ message: `Key with ID "${keyId}" not found` });

    if (!key.projectId || key.isReserved) throw new BadRequestError({ message: "Key is not customer managed" });

    if (key.isDisabled) throw new BadRequestError({ message: "Key is disabled" });

    const permission = await kmsPermissionService.getKmsPermission({ actor, projectId: key.projectId });

    permission.assert({ action: ProjectPermissionCmekActions.Verify, subject: ProjectPermissionSub.Cmek });

    const verify = await kmsKeyService.verifyWithKmsKey({ kmsId: keyId, signingAlgorithm });

    const { signatureValid, algorithm } = await verify({
      isDigest,
      data: Buffer.from(data, "base64"),
      signature: Buffer.from(signature, "base64")
    });

    return {
      signatureValid,
      keyId: key.id,
      projectId: key.projectId,
      signingAlgorithm: algorithm
    };
  };

  const cmekGenerateMac = async ({ keyId, data }: TCmekGenerateMacDTO, actor: TActorContext) => {
    const key = await $findCmekById(keyId);

    if (!key || key.orgId !== actor.org.id) throw new NotFoundError({ message: `Key with ID "${keyId}" not found` });

    if (!key.projectId || key.isReserved) throw new BadRequestError({ message: "Key is not customer managed" });

    if (key.isDisabled) throw new BadRequestError({ message: "Key is disabled" });

    const permission = await kmsPermissionService.getKmsPermission({ actor, projectId: key.projectId });

    permission.assert({ action: ProjectPermissionCmekActions.GenerateMac, subject: ProjectPermissionSub.Cmek });

    if (key.keyUsage !== KmsKeyUsage.GENERATE_VERIFY_MAC) {
      throw new BadRequestError({ message: `Key with ID '${keyId}' is not intended for MAC generation` });
    }

    const generate = await kmsKeyService.generateMac({ kmsId: keyId });

    const { mac, algorithm } = await generate({ data: Buffer.from(data, "base64") });

    return {
      mac: mac.toString("base64"),
      keyId: key.id,
      projectId: key.projectId,
      macAlgorithm: algorithm
    };
  };

  const cmekVerifyMac = async ({ keyId, data, mac }: TCmekVerifyMacDTO, actor: TActorContext) => {
    const key = await $findCmekById(keyId);

    if (!key || key.orgId !== actor.org.id) throw new NotFoundError({ message: `Key with ID "${keyId}" not found` });

    if (!key.projectId || key.isReserved) throw new BadRequestError({ message: "Key is not customer managed" });

    if (key.isDisabled) throw new BadRequestError({ message: "Key is disabled" });

    const permission = await kmsPermissionService.getKmsPermission({ actor, projectId: key.projectId });

    permission.assert({ action: ProjectPermissionCmekActions.VerifyMac, subject: ProjectPermissionSub.Cmek });

    if (key.keyUsage !== KmsKeyUsage.GENERATE_VERIFY_MAC) {
      throw new BadRequestError({ message: `Key with ID '${keyId}' is not intended for MAC verification` });
    }

    const verify = await kmsKeyService.verifyMac({ kmsId: keyId });

    const { macValid, algorithm } = await verify({
      data: Buffer.from(data, "base64"),
      mac: Buffer.from(mac, "base64")
    });

    return {
      macValid,
      keyId: key.id,
      projectId: key.projectId,
      macAlgorithm: algorithm
    };
  };

  const $requireKemKeyForAction = async (
    keyId: string,
    actor: TActorContext,
    action: ProjectPermissionCmekActions.Encapsulate | ProjectPermissionCmekActions.Decapsulate
  ) => {
    const key = await $findCmekById(keyId, { readFrom: ReadFrom.Primary });

    if (!key || key.orgId !== actor.org.id) throw new NotFoundError({ message: `Key with ID "${keyId}" not found` });
    if (!key.projectId) throw new BadRequestError({ message: "Key is not customer managed" });

    const permission = await kmsPermissionService.getKmsPermission({ actor, projectId: key.projectId });
    permission.assert({ action, subject: ProjectPermissionSub.Cmek });

    if (key.isDisabled) throw new BadRequestError({ message: "Key is disabled" });
    if (key.keyUsage !== KmsKeyUsage.ENCAPSULATE_DECAPSULATE) {
      throw new BadRequestError({ message: `Key with ID '${keyId}' is not intended for key encapsulation` });
    }

    return { ...key, projectId: key.projectId };
  };

  const cmekEncapsulate = async ({ keyId }: TCmekEncapsulateDTO, actor: TActorContext) => {
    const key = await $requireKemKeyForAction(keyId, actor, ProjectPermissionCmekActions.Encapsulate);

    const encapsulate = await kmsKeyService.encapsulateWithKmsKey({ kmsId: keyId });
    const { ciphertext, sharedSecret, algorithm } = await encapsulate();

    return {
      ciphertext: ciphertext.toString("base64"),
      sharedSecret: sharedSecret.toString("base64"),
      keyId: key.id,
      keyName: key.name,
      projectId: key.projectId,
      kemAlgorithm: algorithm
    };
  };

  const cmekDecapsulate = async ({ keyId, ciphertext }: TCmekDecapsulateDTO, actor: TActorContext) => {
    const key = await $requireKemKeyForAction(keyId, actor, ProjectPermissionCmekActions.Decapsulate);

    const decapsulate = await kmsKeyService.decapsulateWithKmsKey({ kmsId: keyId });
    const { sharedSecret, algorithm } = await decapsulate({ ciphertext: Buffer.from(ciphertext, "base64") });

    return {
      sharedSecret: sharedSecret.toString("base64"),
      keyId: key.id,
      keyName: key.name,
      projectId: key.projectId,
      kemAlgorithm: algorithm
    };
  };

  const cmekWrapKey = async ({ keyId, plaintext }: TCmekWrapKeyDTO, actor: TActorContext) => {
    const key = await $requireKemKeyForAction(keyId, actor, ProjectPermissionCmekActions.Encapsulate);

    const wrapKey = await kmsKeyService.wrapKeyWithKmsKey({ kmsId: keyId });
    const { wrappedKey, algorithm } = await wrapKey({ plaintext: Buffer.from(plaintext, "base64") });

    return {
      wrappedKey: wrappedKey.toString("base64"),
      keyId: key.id,
      keyName: key.name,
      projectId: key.projectId,
      kemAlgorithm: algorithm
    };
  };

  const cmekUnwrapKey = async ({ keyId, wrappedKey }: TCmekUnwrapKeyDTO, actor: TActorContext) => {
    const key = await $requireKemKeyForAction(keyId, actor, ProjectPermissionCmekActions.Decapsulate);

    const unwrapKey = await kmsKeyService.unwrapKeyWithKmsKey({ kmsId: keyId });
    let result: { plaintext: Buffer<ArrayBuffer>; algorithm: KemAlgorithm };
    try {
      result = await unwrapKey({ wrappedKey: Buffer.from(wrappedKey, "base64") });
    } catch (err) {
      if (!(err instanceof KmsWrappedKeyInvalidError)) throw err;
      throw new BadRequestError({
        message:
          "The wrapped key could not be unwrapped with this key. Check that it was wrapped with this key and has not been modified."
      });
    }

    return {
      plaintext: result.plaintext.toString("base64"),
      keyId: key.id,
      keyName: key.name,
      projectId: key.projectId,
      kemAlgorithm: result.algorithm
    };
  };

  const cmekDecrypt = async ({ keyId, ciphertext }: TCmekDecryptDTO, actor: TActorContext) => {
    const key = await kmsKeyService.findKeyById(keyId);

    if (!key || key.orgId !== actor.org.id) throw new NotFoundError({ message: `Key with ID "${keyId}" not found` });

    if (!key.projectId || key.isReserved) throw new BadRequestError({ message: "Key is not customer managed" });

    if (key.isDisabled) throw new BadRequestError({ message: "Key is disabled" });

    const permission = await kmsPermissionService.getKmsPermission({ actor, projectId: key.projectId });

    permission.assert({ action: ProjectPermissionCmekActions.Decrypt, subject: ProjectPermissionSub.Cmek });

    const decrypt = await kmsKeyService.decryptWithKmsKey({ kmsId: keyId });

    let plaintextBlob: Buffer;
    try {
      plaintextBlob = await decrypt({ cipherTextBlob: Buffer.from(ciphertext, "base64") });
    } catch (err) {
      if (!(err instanceof KmsCiphertextUndecryptableError)) throw err;
      // The ciphertext is caller input, so a blob no key version authenticates is a bad request, not a server fault.
      throw new BadRequestError({
        message:
          "The ciphertext could not be decrypted with this key. Check that it was encrypted with this key and has not been modified."
      });
    }

    return {
      plaintext: plaintextBlob.toString("base64"),
      projectId: key.projectId
    };
  };

  const bulkImportKeys = async (
    { projectId, keys }: TCmekBulkImportKeysDTO,
    actor: TActorContext
  ): Promise<TCmekBulkImportKeysResult> => {
    const permission = await kmsPermissionService.getKmsPermission({ actor, projectId });

    permission.assert({ action: ProjectPermissionCmekActions.Create, subject: ProjectPermissionSub.Cmek });

    const hasPqcKeys = keys.some((entry) => isPqcKmsAlgorithm(entry.algorithm as string));
    let pqcLicensed = true;
    if (hasPqcKeys) {
      const plan = await licenseService.getPlan(actor.org.id);
      pqcLicensed = plan.has(PlanFeature.KmsPqc);
    }

    const results = await Promise.allSettled(
      keys.map(async (entry): Promise<{ id: string; name: string }> => {
        if (isPqcKmsAlgorithm(entry.algorithm as string) && !pqcLicensed) {
          throw new BadRequestError({
            message:
              "Your license does not include PQC algorithms. Please upgrade to the Enterprise plan to use a PQC algorithm."
          });
        }
        const imported = await kmsKeyService.importKeyMaterial({
          key: Buffer.from(entry.keyMaterial, "base64"),
          algorithm: entry.algorithm,
          name: entry.name,
          isReserved: false,
          isExportable: entry.isExportable,
          hasDeleteProtection: entry.hasDeleteProtection,
          projectId,
          orgId: actor.org.id,
          keyUsage: entry.keyUsage
        });
        return { id: imported.id, name: imported.name };
      })
    );

    const importedKeys: { id: string; name: string }[] = [];
    const errors: { name: string; message: string }[] = [];

    results.forEach((result, i) => {
      const entry = keys[i];
      if (!entry) return;
      if (result.status === "fulfilled") {
        importedKeys.push(result.value);
      } else {
        const reason = result.reason as Error;
        let message = "Failed to import key";
        if (
          reason instanceof DatabaseError &&
          (reason.error as { code: string })?.code === DatabaseErrorCode.UniqueViolation
        ) {
          message = `A key with the name "${entry.name}" already exists in this project`;
        } else if (reason instanceof BadRequestError || reason instanceof DomainError) {
          message = reason.message;
        } else {
          logger.error(
            { err: reason, projectId, keyName: entry.name },
            `bulkImportKeys: unexpected error importing KMS key [projectId=${projectId}] [keyName=${entry.name}]`
          );
        }
        errors.push({ name: entry.name, message });
      }
    });

    return { keys: importedKeys, errors, projectId };
  };

  return {
    createCmek,
    updateCmekById,
    rotateCmekById,
    deleteCmekById,
    listCmeksByProjectId,
    cmekEncrypt,
    cmekDecrypt,
    findCmekById,
    findCmekByName,
    cmekSign,
    cmekVerify,
    cmekGenerateMac,
    cmekVerifyMac,
    cmekEncapsulate,
    cmekDecapsulate,
    cmekWrapKey,
    cmekUnwrapKey,
    listSigningAlgorithms,
    getPublicKey,
    getPublicJwks,
    getPrivateKey,
    bulkGetPrivateKeys,
    bulkImportKeys
  };
};
