import crypto from "node:crypto";

import slugify from "@sindresorhus/slugify";

import { ProjectMembershipRole, ProjectType, ProjectVersion, TProjects } from "@app/db/schemas";
import { EntityNotFoundError, PermissionDeniedError, RuleViolationError } from "@app/domains/lib/errors";
import { alphaNumericNanoId } from "@app/lib/nanoid";

export type TProjectRecord = TProjects;

export type TProjectRestoreInput = Partial<TProjectRecord> &
  Pick<TProjectRecord, "id" | "name" | "slug" | "orgId" | "type">;

export type TNewProjectInput = {
  orgId: string;
  name: string;
  description?: string | null;
  // Kept as given. Without one the name gets a random suffix, so two projects can share a name.
  slug?: string | null;
  type: ProjectType;
  kmsSecretManagerKeyId?: string | null;
  hasDeleteProtection?: boolean | null;
};

const toDate = (value: Date | string | null | undefined): Date | null => {
  if (value === null || value === undefined) return null;
  return value instanceof Date ? value : new Date(value);
};

// A slug no project will ask for, so a deleted project stops holding its own.
const releasedSlug = () => `del-${alphaNumericNanoId(20)}`;

export class Project {
  static readonly SOFT_DELETE_GRACE_DAYS = 14;
  static readonly SOFT_DELETE_GRACE_MS = Project.SOFT_DELETE_GRACE_DAYS * 24 * 60 * 60 * 1000;

  private constructor(
    private readonly idValue: string,
    private readonly nameValue: string,
    private slugValue: string,
    private readonly orgIdValue: string,
    private readonly typeValue: ProjectType,
    private readonly createdAtValue: Date,
    private readonly updatedAtValue: Date,
    private readonly versionValue: number,
    private readonly pitVersionLimitValue: number,
    private readonly enforceCapitalizationValue: boolean,
    private readonly secretSharingValue: boolean,
    private readonly showSnapshotsLegacyValue: boolean,
    private readonly secretBlindIndexEnabledValue: boolean,
    private readonly isLegacyAdditionalPrivilegesEnabledValue: boolean,
    private readonly isAgentVaultOriginalValue: boolean,
    private readonly autoCapitalizationValue: boolean | null,
    private readonly upgradeStatusValue: string | null,
    private readonly kmsCertificateKeyIdValue: string | null,
    private readonly auditLogsRetentionDaysValue: number | null,
    private readonly kmsSecretManagerKeyIdValue: string | null,
    private readonly kmsSecretManagerEncryptedDataKeyValue: Buffer | null,
    private readonly descriptionValue: string | null,
    private readonly hasDeleteProtectionValue: boolean | null,
    private readonly defaultProductValue: string | null,
    private readonly secretDetectionIgnoreValuesValue: string[] | null,
    private readonly enforceEncryptedSecretManagerSecretMetadataValue: boolean | null,
    private readonly defaultMembershipRoleValue: string,
    private deleteAfterValue: Date | null,
    private softDeletedAtValue: Date | null,
    private deletedByActorTypeValue: string | null,
    private deletedByActorIdValue: string | null,
    private readonly chosenSlug: boolean
  ) {}

  static create(
    {
      orgId,
      name,
      description = null,
      slug,
      type,
      kmsSecretManagerKeyId = null,
      hasDeleteProtection = null
    }: TNewProjectInput,
    now: Date = new Date()
  ): Project {
    return new Project(
      crypto.randomUUID(),
      name,
      slug || slugify(`${name}-${alphaNumericNanoId(4)}`),
      orgId,
      type,
      now,
      now,
      ProjectVersion.V3,
      10,
      false,
      true,
      false,
      true,
      false,
      false,
      false,
      null,
      null,
      null,
      kmsSecretManagerKeyId,
      null,
      description,
      hasDeleteProtection,
      null,
      null,
      null,
      ProjectMembershipRole.Member,
      null,
      null,
      null,
      null,
      Boolean(slug)
    );
  }

  static restore(record: TProjectRestoreInput): Project {
    const now = new Date();
    return new Project(
      record.id,
      record.name,
      record.slug,
      record.orgId,
      record.type as ProjectType,
      toDate(record.createdAt) ?? now,
      toDate(record.updatedAt) ?? now,
      record.version ?? ProjectVersion.V3,
      record.pitVersionLimit ?? 10,
      record.enforceCapitalization ?? false,
      record.secretSharing ?? true,
      record.showSnapshotsLegacy ?? false,
      record.secretBlindIndexEnabled ?? true,
      record.isLegacyAdditionalPrivilegesEnabled ?? false,
      record.isAgentVaultOriginal ?? false,
      record.autoCapitalization ?? null,
      record.upgradeStatus ?? null,
      record.kmsCertificateKeyId ?? null,
      record.auditLogsRetentionDays ?? null,
      record.kmsSecretManagerKeyId ?? null,
      record.kmsSecretManagerEncryptedDataKey ?? null,
      record.description ?? null,
      record.hasDeleteProtection ?? null,
      record.defaultProduct ?? null,
      record.secretDetectionIgnoreValues ?? null,
      record.enforceEncryptedSecretManagerSecretMetadata ?? null,
      record.defaultMembershipRole ?? ProjectMembershipRole.Member,
      toDate(record.deleteAfter),
      toDate(record.softDeletedAt),
      record.deletedByActorType ?? null,
      record.deletedByActorId ?? null,
      false
    );
  }

  // A deleted project keeps its slug until the cleanup worker removes it, so a new project can't take it yet.
  static assertSlugFree(slug: string, holder: { deleteAfter?: Date | null } | null, now: Date = new Date()): void {
    if (!holder?.deleteAfter) return;
    throw new RuleViolationError({
      message:
        new Date(holder.deleteAfter).getTime() > now.getTime()
          ? `Project slug '${slug}' is held by a pending-deletion project. Permanently delete that project first, then retry.`
          : `Project slug '${slug}' is held by a project that is being permanently deleted. Try again in a few minutes.`
    });
  }

  static deletedNotFound(projectId: string): EntityNotFoundError {
    return new EntityNotFoundError({ message: `Deleted project with ID '${projectId}' not found` });
  }

  static gracePeriodElapsed(): RuleViolationError {
    return new RuleViolationError({
      message: "Cannot restore project: its deletion grace period has already elapsed."
    });
  }

  get id(): string {
    return this.idValue;
  }

  get name(): string {
    return this.nameValue;
  }

  get slug(): string {
    return this.slugValue;
  }

  get orgId(): string {
    return this.orgIdValue;
  }

  get type(): ProjectType {
    return this.typeValue;
  }

  get version(): number {
    return this.versionValue;
  }

  get hasChosenSlug(): boolean {
    return this.chosenSlug;
  }

  // Null when the project keeps its plan's retention.
  get auditLogsRetentionDays(): number | null {
    return this.auditLogsRetentionDaysValue;
  }

  get enforcesEncryptedSecretMetadata(): boolean {
    return Boolean(this.enforceEncryptedSecretManagerSecretMetadataValue);
  }

  get allowsAdditionalPrivileges(): boolean {
    return this.isLegacyAdditionalPrivilegesEnabledValue;
  }

  // A built-in role's slug, or a custom role's id.
  get defaultMembershipRole(): string {
    return this.defaultMembershipRoleValue;
  }

  get hasDeleteProtection(): boolean {
    return Boolean(this.hasDeleteProtectionValue);
  }

  get deleteAfter(): Date | null {
    return this.deleteAfterValue;
  }

  get softDeletedAt(): Date | null {
    return this.softDeletedAtValue;
  }

  get deletedByActorType(): string | null {
    return this.deletedByActorTypeValue;
  }

  get deletedByActorId(): string | null {
    return this.deletedByActorIdValue;
  }

  // Omit type for checks every project type shares.
  assertUsableBy({ orgId, type }: { orgId: string; type?: ProjectType }): void {
    if (this.orgIdValue !== orgId) {
      throw new PermissionDeniedError({ message: "This project does not belong to your selected organization." });
    }
    if (type && type !== this.typeValue) {
      throw new RuleViolationError({
        message: `The project is of type ${this.typeValue}. Operations of type ${type} are not allowed.`
      });
    }
  }

  assertDeletable(): void {
    if (this.hasDeleteProtectionValue) {
      throw new PermissionDeniedError({ message: "Project delete protection is enabled" });
    }
  }

  assertDeletedInOrg(orgId: string): void {
    if (this.orgIdValue !== orgId || !this.deleteAfterValue) {
      throw Project.deletedNotFound(this.idValue);
    }
  }

  assertRestorable(now: Date = new Date()): void {
    if (!this.deleteAfterValue || this.deleteAfterValue.getTime() <= now.getTime()) {
      throw Project.gracePeriodElapsed();
    }
  }

  // Restorable until the grace period ends, and it keeps its slug meanwhile. Everything else gets purged on the cleanup
  // worker's next run and frees the slug.
  softDelete({
    hardDelete,
    gracePeriod,
    deletedBy,
    now = new Date()
  }: {
    hardDelete: boolean;
    gracePeriod: boolean;
    deletedBy: { type: string; id: string };
    now?: Date;
  }): { hasGracePeriod: boolean } {
    const hasGracePeriod = !hardDelete && gracePeriod;
    this.deleteAfterValue = hasGracePeriod ? new Date(now.getTime() + Project.SOFT_DELETE_GRACE_MS) : now;
    this.softDeletedAtValue = now;
    this.deletedByActorTypeValue = deletedBy.type;
    this.deletedByActorIdValue = deletedBy.id;
    if (!hasGracePeriod) this.slugValue = releasedSlug();
    return { hasGracePeriod };
  }

  expire(now: Date = new Date()): void {
    this.deleteAfterValue = now;
    this.slugValue = releasedSlug();
  }

  toJSON(): TProjectRecord {
    return {
      id: this.idValue,
      name: this.nameValue,
      slug: this.slugValue,
      orgId: this.orgIdValue,
      type: this.typeValue,
      createdAt: this.createdAtValue,
      updatedAt: this.updatedAtValue,
      version: this.versionValue,
      pitVersionLimit: this.pitVersionLimitValue,
      enforceCapitalization: this.enforceCapitalizationValue,
      secretSharing: this.secretSharingValue,
      showSnapshotsLegacy: this.showSnapshotsLegacyValue,
      secretBlindIndexEnabled: this.secretBlindIndexEnabledValue,
      isLegacyAdditionalPrivilegesEnabled: this.isLegacyAdditionalPrivilegesEnabledValue,
      isAgentVaultOriginal: this.isAgentVaultOriginalValue,
      autoCapitalization: this.autoCapitalizationValue,
      upgradeStatus: this.upgradeStatusValue,
      kmsCertificateKeyId: this.kmsCertificateKeyIdValue,
      auditLogsRetentionDays: this.auditLogsRetentionDaysValue,
      kmsSecretManagerKeyId: this.kmsSecretManagerKeyIdValue,
      kmsSecretManagerEncryptedDataKey: this.kmsSecretManagerEncryptedDataKeyValue,
      description: this.descriptionValue,
      hasDeleteProtection: this.hasDeleteProtectionValue,
      defaultProduct: this.defaultProductValue,
      secretDetectionIgnoreValues: this.secretDetectionIgnoreValuesValue,
      enforceEncryptedSecretManagerSecretMetadata: this.enforceEncryptedSecretManagerSecretMetadataValue,
      defaultMembershipRole: this.defaultMembershipRoleValue,
      deleteAfter: this.deleteAfterValue,
      softDeletedAt: this.softDeletedAtValue,
      deletedByActorType: this.deletedByActorTypeValue,
      deletedByActorId: this.deletedByActorIdValue
    };
  }
}
