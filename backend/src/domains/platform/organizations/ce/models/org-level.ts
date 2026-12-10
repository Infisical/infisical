import { OrganizationActionScope } from "@app/db/schemas";
import type { TActorOrg } from "@app/domains/lib/actor-context";
import { PermissionDeniedError, RuleViolationError } from "@app/domains/lib/errors";

import { SsoPolicy } from "./sso-policy";

// The org a request acts at, root or sub-org, and the rules that follow from its place in the org tree.
export class OrgLevel {
  private constructor(private readonly org: Pick<TActorOrg, "id" | "rootOrgId" | "ssoPolicy">) {}

  static of(org: TActorOrg): OrgLevel {
    return new OrgLevel({ id: org.id, rootOrgId: org.rootOrgId, ssoPolicy: { ...org.ssoPolicy } });
  }

  get id(): string {
    return this.org.id;
  }

  isSubOrg(): boolean {
    return this.org.rootOrgId !== this.org.id;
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
    if (group.orgId === this.org.id) {
      throw new RuleViolationError({
        message: `Group '${group.name}' belongs to this organization. Only groups from the parent organization can be linked to it.`
      });
    }
  }

  assertGroupIsUnlinkable(group: { orgId: string; name: string }): void {
    if (group.orgId === this.org.id) {
      throw new RuleViolationError({
        message: `Group '${group.name}' belongs to this organization and can't be unlinked from it. Delete the group instead.`
      });
    }
  }

  isLinkedFromRoot(member: { orgId: string }): boolean {
    return this.isSubOrg() && member.orgId !== this.org.id;
  }

  // A sub-org sees its own groups and its root org's.
  isGroupVisible(group: { orgId: string }): boolean {
    return group.orgId === this.org.id || group.orgId === this.org.rootOrgId;
  }

  // Comes from the root org: every session in the org tree has to satisfy it.
  ssoPolicy(): SsoPolicy {
    return SsoPolicy.restore({ rootOrgId: this.org.rootOrgId, ...this.org.ssoPolicy });
  }
}
