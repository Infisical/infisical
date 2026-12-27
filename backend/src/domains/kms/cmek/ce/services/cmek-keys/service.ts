import type { TKmsPermissionService } from "@app/domains/kms/kms/ce/module";
import type { TActorContext } from "@app/domains/lib/actor-context";
import { ReadFrom } from "@app/domains/lib/data-access";
import { DomainError, EntityNotFoundError, RuleViolationError } from "@app/domains/lib/errors";
import type {
  KmsKeyOrderBy,
  KmsKeyUsage,
  TKmsKeyAlgorithm,
  TKmsKeyService
} from "@app/domains/platform/kms-core/ce/module";
import { Plan, PlanFeature, TLicenseService } from "@app/domains/platform/license/ce/module";
import { ProjectPermissionCmekActions, ProjectPermissionSub } from "@app/domains/platform/projects/ce/module";
import { DatabaseErrorCode } from "@app/lib/error-codes";
import { isBadRequestError } from "@app/lib/errors/guards";
import { hasPostgresErrorCode } from "@app/lib/errors/postgres";
import { logger } from "@app/lib/logger";
import type { OrderByDirection } from "@app/lib/types";

import { Cmek } from "../../models/cmek";
import { CmekType } from "../../models/cmek-type";
import { TPublicJwks, TPublicJwksCache } from "../dependencies";
import { authorizeKeyAction, findCmek, getKeyPermission, requireCmek } from "../helpers/cmek-access";
import { assertCanReadPublicKeyInfo } from "../helpers/public-key-access";

type TCreateCmekInput = {
  projectId: string;
  name: string;
  description?: string;
  encryptionAlgorithm: TKmsKeyAlgorithm;
  keyUsage: KmsKeyUsage;
  isExportable?: boolean;
  hasDeleteProtection?: boolean;
  isPublicKeyPublished?: boolean;
  actor: TActorContext;
};

type TUpdateCmekInput = {
  keyId: string;
  name?: string;
  isDisabled?: boolean;
  description?: string;
  hasDeleteProtection?: boolean;
  isPublicKeyPublished?: boolean;
  actor: TActorContext;
};

type TListCmeksInput = {
  projectId: string;
  offset?: number;
  limit?: number;
  orderBy?: KmsKeyOrderBy;
  orderDirection?: OrderByDirection;
  search?: string;
  actor: TActorContext;
};

export type TImportCmekEntry = {
  name: string;
  algorithm: TKmsKeyAlgorithm;
  keyUsage: KmsKeyUsage;
  // Base64.
  keyMaterial: string;
  isExportable?: boolean;
  hasDeleteProtection?: boolean;
};

type TImportedCmek = { id: string; name: string };
type TFailedCmekImport = { name: string; message: string };

type TExportedCmek = {
  keyId: string;
  name: string;
  keyUsage: string;
  algorithm: string;
  privateKey: string;
  publicKey?: string;
};

// Key material and public keys are returned base64 encoded.
export type TCmekKeysService = {
  createCmek(input: TCreateCmekInput): Promise<Cmek>;
  updateCmek(input: TUpdateCmekInput): Promise<Cmek>;
  rotateCmek(input: { keyId: string; actor: TActorContext }): Promise<Cmek>;
  // Returns the key as it was before the delete.
  deleteCmek(input: { keyId: string; actor: TActorContext }): Promise<Cmek>;
  listCmeks(input: TListCmeksInput): Promise<{ cmeks: Cmek[]; totalCount: number }>;
  getCmekById(input: { keyId: string; actor: TActorContext }): Promise<Cmek>;
  getCmekByName(input: { name: string; projectId: string; actor: TActorContext }): Promise<Cmek>;
  getPublicKey(input: {
    keyId: string;
    actor: TActorContext;
  }): Promise<{ publicKey: string; projectId: string; keyName: string }>;
  // For anyone, signed in or not.
  getPublicJwks(keyId: string): Promise<TPublicJwks>;
  exportPrivateKey(input: {
    keyId: string;
    actor: TActorContext;
  }): Promise<{ privateKey: string; projectId: string; keyName: string }>;
  bulkExportPrivateKeys(input: {
    keyIds: string[];
    actor: TActorContext;
  }): Promise<{ keys: TExportedCmek[]; projectId: string }>;
  // One key failing doesn't stop the others.
  bulkImportKeys(input: {
    projectId: string;
    keys: TImportCmekEntry[];
    actor: TActorContext;
  }): Promise<{ keys: TImportedCmek[]; errors: TFailedCmekImport[] }>;
};

const isNameTaken = (err: unknown) => hasPostgresErrorCode(err, DatabaseErrorCode.UniqueViolation);

const nameTakenInProject = (name: string, projectId: string) =>
  new RuleViolationError({
    message: `A KMS key with the name "${name}" already exists for the project with ID "${projectId}"`
  });

const assertPqcOnPlan = (plan: Plan) =>
  plan.assert(
    PlanFeature.KmsPqc,
    "Your license does not include PQC algorithms. Please upgrade to the Enterprise plan to use a PQC algorithm."
  );

const toExportedCmek = async (key: Cmek, material: Buffer | undefined): Promise<TExportedCmek> => {
  if (!material) throw new EntityNotFoundError({ message: `Key material not found for key ID "${key.id}"` });
  const publicKey = await key.publicKeyOf(material);
  const { id, name, keyUsage } = key.toJSON();
  return {
    keyId: id,
    name,
    keyUsage,
    algorithm: key.encryptionAlgorithm,
    privateKey: material.toString("base64"),
    ...(publicKey ? { publicKey: publicKey.toString("base64") } : {})
  };
};

const describeImportFailure = (err: unknown, { name, projectId }: { name: string; projectId: string }): string => {
  if (isNameTaken(err)) return `A key with the name "${name}" already exists in this project`;
  if (isBadRequestError(err) || err instanceof DomainError) return err.message;
  logger.error(
    { err, projectId, keyName: name },
    `bulkImportKeys: unexpected error importing KMS key [projectId=${projectId}] [keyName=${name}]`
  );
  return "Failed to import key";
};

export class CmekKeysService implements TCmekKeysService {
  constructor(
    private readonly kmsKeyService: TKmsKeyService,
    private readonly kmsPermissionService: TKmsPermissionService,
    private readonly licenseService: TLicenseService,
    private readonly publicJwksCache: TPublicJwksCache
  ) {}

  async createCmek({ projectId, actor, ...input }: TCreateCmekInput): Promise<Cmek> {
    const permission = await this.kmsPermissionService.getKmsPermission({ actor, projectId });
    permission.assert({ action: ProjectPermissionCmekActions.Create, subject: ProjectPermissionSub.Cmek });

    const type = CmekType.create({ keyUsage: input.keyUsage, algorithm: input.encryptionAlgorithm });
    if (input.isPublicKeyPublished) {
      permission.assert({ action: ProjectPermissionCmekActions.PublishPublicKey, subject: ProjectPermissionSub.Cmek });
      type.assertCanPublishPublicKey(input.name);
    }
    if (type.needsPqcPlan) assertPqcOnPlan(await this.licenseService.getPlan(actor.org.id));

    try {
      return Cmek.restore(
        await this.kmsKeyService.generateKmsKey({ ...input, orgId: actor.org.id, projectId, isReserved: false })
      );
    } catch (err) {
      if (isNameTaken(err)) throw nameTakenInProject(input.name, projectId);
      throw err;
    }
  }

  async updateCmek({ keyId, actor, ...changes }: TUpdateCmekInput): Promise<Cmek> {
    const key = await this.requireCmekToChange(keyId, actor);
    const { projectId, permission } = await authorizeKeyAction(this.kmsPermissionService, {
      key,
      actor,
      action: ProjectPermissionCmekActions.Edit
    });

    if (changes.isPublicKeyPublished !== undefined) {
      permission.assert({ action: ProjectPermissionCmekActions.PublishPublicKey, subject: ProjectPermissionSub.Cmek });
      if (changes.isPublicKeyPublished) key.assertCanPublishPublicKey();
    }

    try {
      const updated = await this.kmsKeyService.updateKeyAttributes(keyId, changes);
      await this.publicJwksCache.clear(keyId);
      return Cmek.restore(updated);
    } catch (err) {
      if (isNameTaken(err)) throw nameTakenInProject(changes.name as string, projectId);
      throw err;
    }
  }

  async rotateCmek({ keyId, actor }: { keyId: string; actor: TActorContext }): Promise<Cmek> {
    const key = await this.requireCmekToChange(keyId, actor);
    await authorizeKeyAction(this.kmsPermissionService, {
      key,
      actor,
      action: ProjectPermissionCmekActions.Rotate,
      mustBeEnabled: true
    });

    const { version } = await this.kmsKeyService.rotateKmsKey(keyId);
    return key.rotatedTo(version);
  }

  async deleteCmek({ keyId, actor }: { keyId: string; actor: TActorContext }): Promise<Cmek> {
    const key = await this.requireCmekToChange(keyId, actor);
    await authorizeKeyAction(this.kmsPermissionService, { key, actor, action: ProjectPermissionCmekActions.Delete });

    const deleted = await this.kmsKeyService.deleteKey(keyId);
    if (!deleted) {
      throw new RuleViolationError({
        message: `Key with ID ${keyId} has delete protection enabled. Disable delete protection on the key before deleting it.`
      });
    }

    await this.publicJwksCache.clear(keyId);
    return key;
  }

  async listCmeks({ projectId, actor, ...page }: TListCmeksInput): Promise<{ cmeks: Cmek[]; totalCount: number }> {
    const permission = await this.kmsPermissionService.getKmsPermission({ actor, projectId });
    permission.assert({ action: ProjectPermissionCmekActions.Read, subject: ProjectPermissionSub.Cmek });

    const { keys, totalCount } = await this.kmsKeyService.listProjectKeys({ projectId, ...page });
    return { cmeks: keys.map((key) => Cmek.restore(key)), totalCount };
  }

  async getCmekById({ keyId, actor }: { keyId: string; actor: TActorContext }): Promise<Cmek> {
    const key = await requireCmek(this.kmsKeyService, { keyId, actor });
    await authorizeKeyAction(this.kmsPermissionService, { key, actor, action: ProjectPermissionCmekActions.Read });
    return key;
  }

  async getCmekByName({
    name,
    projectId,
    actor
  }: {
    name: string;
    projectId: string;
    actor: TActorContext;
  }): Promise<Cmek> {
    const [details] = await this.kmsKeyService.findKeys({ name, projectId, isReserved: false });
    const key = details && Cmek.restore(details);
    if (!key?.isCmek || !key.belongsToOrg(actor.org.id)) {
      throw new EntityNotFoundError({
        message: `Key with name "${name}" not found for project with ID "${projectId}"`
      });
    }
    await authorizeKeyAction(this.kmsPermissionService, { key, actor, action: ProjectPermissionCmekActions.Read });
    return key;
  }

  async getPublicKey({ keyId, actor }: { keyId: string; actor: TActorContext }) {
    const key = await requireCmek(this.kmsKeyService, { keyId, actor }, { readFrom: ReadFrom.Primary });
    const { projectId, permission } = await getKeyPermission(this.kmsPermissionService, { key, actor });
    assertCanReadPublicKeyInfo(permission, key);
    key.assertEnabled();

    const publicKey = await this.kmsKeyService.getPublicKey({ kmsId: keyId }, { readFrom: ReadFrom.Primary });
    return { publicKey: publicKey.toString("base64"), projectId, keyName: key.name };
  }

  // Cached so anonymous fetches don't each decrypt the key.
  async getPublicJwks(keyId: string): Promise<TPublicJwks> {
    const cached = await this.publicJwksCache.get(keyId);
    if (cached) return cached;

    // Unpublished, disabled and missing keys all read as missing, so outsiders can't tell them apart.
    const published = await this.kmsKeyService.findPublishedKeyById(keyId);
    const key = published && Cmek.restore(published);
    if (!key?.isServedPublicly) {
      throw new EntityNotFoundError({ message: `KMS key with ID '${keyId}' not found` });
    }

    // Read on the primary, or a lagging replica could serve and re-cache a key that was just unpublished or disabled.
    const publicKey = await this.kmsKeyService.getPublicKey({ kmsId: keyId }, { readFrom: ReadFrom.Primary });
    const jwks = { keys: [key.toPublicJwk(publicKey)] };
    await this.publicJwksCache.set(keyId, jwks);
    return jwks;
  }

  async exportPrivateKey({ keyId, actor }: { keyId: string; actor: TActorContext }) {
    const key = await requireCmek(this.kmsKeyService, { keyId, actor }, { readFrom: ReadFrom.Primary });
    const { projectId } = await authorizeKeyAction(this.kmsPermissionService, {
      key,
      actor,
      action: ProjectPermissionCmekActions.ExportPrivateKey,
      mustBeEnabled: true
    });
    key.assertExportable();

    const material = await this.kmsKeyService.getKeyMaterial({ kmsId: keyId }, { readFrom: ReadFrom.Primary });
    return { privateKey: material.toString("base64"), projectId, keyName: key.name };
  }

  async bulkExportPrivateKeys({ keyIds, actor }: { keyIds: string[]; actor: TActorContext }) {
    if (keyIds.length === 0) throw new RuleViolationError({ message: "At least one key ID is required" });

    const keys = await this.requireCmeks([...new Set(keyIds)], actor);
    const projectIds = keys.map((key) => {
      const projectId = key.assertCustomerManaged({ withId: true });
      key.assertEnabled({ withId: true });
      return projectId;
    });
    const [projectId] = projectIds;
    if (projectIds.some((id) => id !== projectId)) {
      throw new RuleViolationError({ message: "All keys must belong to the same project" });
    }

    const permission = await this.kmsPermissionService.getKmsPermission({ actor, projectId });
    permission.assert({ action: ProjectPermissionCmekActions.ExportPrivateKey, subject: ProjectPermissionSub.Cmek });
    keys.forEach((key) => key.assertExportable());

    const materials = await this.kmsKeyService.getBulkKeyMaterial(
      { kmsIds: keys.map((key) => key.id) },
      { readFrom: ReadFrom.Primary }
    );
    const materialByKeyId = new Map(materials.map(({ kmsId, keyMaterial }) => [kmsId, keyMaterial]));

    const exported = await Promise.all(keys.map((key) => toExportedCmek(key, materialByKeyId.get(key.id))));
    return { keys: exported, projectId };
  }

  async bulkImportKeys({
    projectId,
    keys,
    actor
  }: {
    projectId: string;
    keys: TImportCmekEntry[];
    actor: TActorContext;
  }) {
    const permission = await this.kmsPermissionService.getKmsPermission({ actor, projectId });
    permission.assert({ action: ProjectPermissionCmekActions.Create, subject: ProjectPermissionSub.Cmek });

    const needsPqcPlan = (entry: TImportCmekEntry) => CmekType.create(entry).needsPqcPlan;
    const pqcPlan = keys.some(needsPqcPlan) ? await this.licenseService.getPlan(actor.org.id) : null;

    const results = await Promise.allSettled(
      keys.map(async (entry): Promise<TImportedCmek> => {
        if (pqcPlan && needsPqcPlan(entry)) assertPqcOnPlan(pqcPlan);
        const { keyMaterial, ...attributes } = entry;
        const { id, name } = await this.kmsKeyService.importKeyMaterial({
          ...attributes,
          key: Buffer.from(keyMaterial, "base64"),
          isReserved: false,
          projectId,
          orgId: actor.org.id
        });
        return { id, name };
      })
    );

    const imported: TImportedCmek[] = [];
    const errors: TFailedCmekImport[] = [];
    results.forEach((result, index) => {
      if (result.status === "fulfilled") {
        imported.push(result.value);
        return;
      }
      const { name } = keys[index];
      errors.push({ name, message: describeImportFailure(result.reason, { name, projectId }) });
    });
    return { keys: imported, errors };
  }

  private async requireCmekToChange(keyId: string, actor: TActorContext): Promise<Cmek> {
    const key = await findCmek(this.kmsKeyService, { keyId, actor });
    if (!key) throw new EntityNotFoundError({ message: `Key with ID ${keyId} not found` });
    return key;
  }

  private async requireCmeks(keyIds: string[], actor: TActorContext): Promise<Cmek[]> {
    const found = await this.kmsKeyService.findKeys({ ids: keyIds, isReserved: false }, { readFrom: ReadFrom.Primary });
    const keys = found
      .map((details) => Cmek.restore(details))
      .filter((key) => key.isCmek && key.belongsToOrg(actor.org.id));

    if (keys.length === 0) throw new EntityNotFoundError({ message: "No keys found for the provided IDs" });
    if (keys.length !== keyIds.length) {
      const foundIds = new Set(keys.map((key) => key.id));
      const missingIds = keyIds.filter((id) => !foundIds.has(id));
      throw new EntityNotFoundError({ message: `Keys not found for IDs: ${missingIds.join(", ")}` });
    }
    return keys;
  }
}
