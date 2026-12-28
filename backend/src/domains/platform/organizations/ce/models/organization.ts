import crypto from "node:crypto";

import slugify from "@sindresorhus/slugify";

import { RuleViolationError } from "@app/domains/lib/errors";
import { asDate } from "@app/lib/fn/dates";
import { alphaNumericNanoId } from "@app/lib/nanoid";

// The columns of `organizations` Org Core owns. The rest of the row (SSO, MFA, AI, billing settings) belongs to other
// domains and is read only as TOrganizationView, for API responses.
export type TOrganizationRecord = {
  id: string;
  name: string;
  slug: string;
  // Null for a root org.
  rootOrgId: string | null;
  parentOrgId: string | null;
  createdByUserId: string | null;
  // New orgs write the org-scoped secret value digest from day one, so no backfill. The column defaults to false so an
  // org an older replica creates mid-deploy isn't marked complete.
  orgWideSecretValueTrackingEnabled: boolean;
  shouldUseNewPrivilegeSystem: boolean;
  privilegeUpgradeInitiatedAt: Date | null;
  privilegeUpgradeInitiatedByUsername: string | null;
  createdAt: Date;
  updatedAt: Date;
};

export class Organization {
  private constructor(
    private readonly orgId: string,
    private readonly orgName: string,
    private readonly orgSlug: string,
    private readonly rootOrgId: string | null,
    private readonly parentOrgId: string | null,
    private readonly createdByUserId: string | null,
    private readonly orgWideSecretValueTrackingEnabled: boolean,
    private usesNewPrivilegeSystem: boolean,
    private privilegeUpgradeInitiatedAt: Date | null,
    private privilegeUpgradeInitiatedByUsername: string | null,
    private readonly createdAt: Date,
    private updatedAt: Date
  ) {}

  // The random slug suffix lets two orgs share a name.
  static create(
    { name, createdByUserId = null }: { name: string; createdByUserId?: string | null },
    now: Date = new Date()
  ): Organization {
    return Organization.restore({
      id: crypto.randomUUID(),
      name,
      slug: slugify(`${name}-${alphaNumericNanoId(4)}`),
      rootOrgId: null,
      parentOrgId: null,
      createdByUserId,
      orgWideSecretValueTrackingEnabled: true,
      shouldUseNewPrivilegeSystem: true,
      privilegeUpgradeInitiatedAt: null,
      privilegeUpgradeInitiatedByUsername: null,
      createdAt: now,
      updatedAt: now
    });
  }

  // Org Management names the sub-org and checks its slug is free under the parent.
  static createSubOrganization(
    {
      id,
      name,
      slug,
      rootOrgId,
      parentOrgId
    }: { id: string; name: string; slug: string; rootOrgId: string; parentOrgId: string },
    now: Date = new Date()
  ): Organization {
    return Organization.restore({
      id,
      name,
      slug,
      rootOrgId,
      parentOrgId,
      createdByUserId: null,
      orgWideSecretValueTrackingEnabled: true,
      shouldUseNewPrivilegeSystem: true,
      privilegeUpgradeInitiatedAt: null,
      privilegeUpgradeInitiatedByUsername: null,
      createdAt: now,
      updatedAt: now
    });
  }

  static restore(record: TOrganizationRecord): Organization {
    return new Organization(
      record.id,
      record.name,
      record.slug,
      record.rootOrgId ?? null,
      record.parentOrgId ?? null,
      record.createdByUserId ?? null,
      Boolean(record.orgWideSecretValueTrackingEnabled),
      Boolean(record.shouldUseNewPrivilegeSystem),
      asDate(record.privilegeUpgradeInitiatedAt) ?? null,
      record.privilegeUpgradeInitiatedByUsername ?? null,
      asDate(record.createdAt),
      asDate(record.updatedAt)
    );
  }

  get id(): string {
    return this.orgId;
  }

  get name(): string {
    return this.orgName;
  }

  get slug(): string {
    return this.orgSlug;
  }

  // The root of the org's tree: the org itself for a root org.
  get rootId(): string {
    return this.rootOrgId ?? this.orgId;
  }

  get shouldUseNewPrivilegeSystem(): boolean {
    return this.usesNewPrivilegeSystem;
  }

  isSubOrg(): boolean {
    return this.rootOrgId !== null;
  }

  // One-way: denials are only recorded on the new privilege system.
  upgradePrivilegeSystem({ initiatedByUsername, at }: { initiatedByUsername: string; at: Date }): void {
    if (this.usesNewPrivilegeSystem) {
      throw new RuleViolationError({ message: "Privilege system already upgraded" });
    }
    this.usesNewPrivilegeSystem = true;
    this.privilegeUpgradeInitiatedAt = at;
    this.privilegeUpgradeInitiatedByUsername = initiatedByUsername;
    this.updatedAt = at;
  }

  toJSON(): TOrganizationRecord {
    return {
      id: this.orgId,
      name: this.orgName,
      slug: this.orgSlug,
      rootOrgId: this.rootOrgId,
      parentOrgId: this.parentOrgId,
      createdByUserId: this.createdByUserId,
      orgWideSecretValueTrackingEnabled: this.orgWideSecretValueTrackingEnabled,
      shouldUseNewPrivilegeSystem: this.usesNewPrivilegeSystem,
      privilegeUpgradeInitiatedAt: this.privilegeUpgradeInitiatedAt,
      privilegeUpgradeInitiatedByUsername: this.privilegeUpgradeInitiatedByUsername,
      createdAt: this.createdAt,
      updatedAt: this.updatedAt
    };
  }
}
