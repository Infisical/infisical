import crypto from "node:crypto";

import slugify from "@sindresorhus/slugify";

import { OrganizationActionScope } from "@app/db/schemas";
import type { TActorOrg, TActorOrgSsoPolicy } from "@app/domains/lib/actor-context";
import { PermissionDeniedError, RuleViolationError } from "@app/domains/lib/errors";
import { alphaNumericNanoId } from "@app/lib/nanoid";

import { SsoPolicy } from "./sso-policy";

export type TOrganizationRecord = {
  id: string;
  name: string;
  // Null when built from the request's org, which has no slug.
  slug: string | null;
  // Same as id for a root org.
  rootOrgId: string;
  parentOrgId: string;
  createdByUserId: string | null;
  shouldUseNewPrivilegeSystem: boolean;
  // New orgs write the org-scoped secret value digest from day one, so no backfill. The column defaults to false so an
  // org an older replica creates mid-deploy isn't marked complete.
  orgWideSecretValueTrackingEnabled: boolean;
  ssoPolicy: TActorOrgSsoPolicy;
};

const NO_SSO_POLICY: TActorOrgSsoPolicy = {
  authEnforced: false,
  googleSsoAuthEnforced: false,
  bypassOrgAuthEnabled: false
};

// An org as the level a request acts at, root or sub-org, and the rules that follow from it. Built from the
// request's org, or new for a root org about to be inserted. Reads for the API return the store's rows instead:
// they carry columns other domains own and no rule applies to them.
export class Organization {
  private constructor(private readonly record: TOrganizationRecord) {}

  // The random slug suffix lets two orgs share a name.
  static create({ name, createdByUserId = null }: { name: string; createdByUserId?: string | null }): Organization {
    const id = crypto.randomUUID();
    return new Organization({
      id,
      name,
      slug: slugify(`${name}-${alphaNumericNanoId(4)}`),
      rootOrgId: id,
      parentOrgId: id,
      createdByUserId,
      shouldUseNewPrivilegeSystem: true,
      orgWideSecretValueTrackingEnabled: true,
      ssoPolicy: { ...NO_SSO_POLICY }
    });
  }

  static fromActorOrg(org: TActorOrg): Organization {
    return new Organization({
      id: org.id,
      name: org.name,
      slug: null,
      rootOrgId: org.rootOrgId,
      parentOrgId: org.parentOrgId,
      createdByUserId: null,
      shouldUseNewPrivilegeSystem: org.shouldUseNewPrivilegeSystem,
      orgWideSecretValueTrackingEnabled: false,
      ssoPolicy: { ...org.ssoPolicy }
    });
  }

  get id(): string {
    return this.record.id;
  }

  get rootOrgId(): string {
    return this.record.rootOrgId;
  }

  get createdByUserId(): string | null {
    return this.record.createdByUserId;
  }

  isSubOrg(): boolean {
    return this.record.rootOrgId !== this.record.id;
  }

  assertLevel(scope: OrganizationActionScope): void {
    if (scope === OrganizationActionScope.ParentOrganization && this.isSubOrg()) {
      throw new PermissionDeniedError({ message: "Child organization cannot do this operation" });
    }
    if (scope === OrganizationActionScope.ChildOrganization && !this.isSubOrg()) {
      throw new PermissionDeniedError({ message: "Parent organization cannot do this operation" });
    }
  }

  // Groups belong to the root org, so only a sub-org links them.
  assertCanLinkGroups(): void {
    if (!this.isSubOrg()) {
      throw new RuleViolationError({
        message: "Organization membership cannot be created for groups in root organization"
      });
    }
  }

  assertGroupIsLinkable(group: { orgId: string; name: string }): void {
    if (group.orgId === this.record.id) {
      throw new RuleViolationError({
        message: `Group '${group.name}' belongs to this organization. Only groups from the parent organization can be linked to it.`
      });
    }
  }

  assertGroupIsUnlinkable(group: { orgId: string; name: string }): void {
    if (group.orgId === this.record.id) {
      throw new RuleViolationError({
        message: `Group '${group.name}' belongs to this organization and can't be unlinked from it. Delete the group instead.`
      });
    }
  }

  isLinkedFromRoot(group: { orgId: string }): boolean {
    return this.isSubOrg() && group.orgId !== this.record.id;
  }

  // A sub-org sees its own groups and its root org's.
  isGroupVisible(group: { orgId: string }): boolean {
    return group.orgId === this.record.id || group.orgId === this.record.rootOrgId;
  }

  // Comes from the root org: every session in the org tree has to satisfy it.
  ssoPolicy(): SsoPolicy {
    return SsoPolicy.restore({ rootOrgId: this.record.rootOrgId, ...this.record.ssoPolicy });
  }

  toJSON(): TOrganizationRecord {
    return { ...this.record, ssoPolicy: { ...this.record.ssoPolicy } };
  }
}
