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
  // Null when the org was loaded as the request's org, which carries no slug.
  slug: string | null;
  // Same as id for a root org.
  rootOrgId: string;
  parentOrgId: string;
  createdByUserId: string | null;
  shouldUseNewPrivilegeSystem: boolean;
  // An org created here writes the org-scoped secret value digest on every secret from the start, so it needs no
  // backfill. The column defaults to false so an org an older replica creates mid-deploy is not marked complete.
  orgWideSecretValueTrackingEnabled: boolean;
  ssoPolicy: TActorOrgSsoPolicy;
};

const NO_SSO_POLICY: TActorOrgSsoPolicy = {
  authEnforced: false,
  googleSsoAuthEnforced: false,
  bypassOrgAuthEnabled: false
};

export class Organization {
  private constructor(private readonly record: TOrganizationRecord) {}

  // A new root org. The slug gets a random suffix so two orgs can share a name.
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

  static restore(record: TOrganizationRecord): Organization {
    return new Organization({ ...record, ssoPolicy: { ...record.ssoPolicy } });
  }

  // The org a request acts in, as the auth middleware loaded it.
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

  // Groups belong to the root org; a sub-org only links them, so only a sub-org can hold a group membership it
  // didn't create the group for.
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

  // A group of the org's root, linked into a sub-org.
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
