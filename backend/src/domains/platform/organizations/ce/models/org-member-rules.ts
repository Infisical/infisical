import { OrgMembershipRole } from "@app/db/schemas";
import { RuleViolationError } from "@app/domains/lib/errors";

import {
  OrgPermissionGroupActions,
  OrgPermissionIdentityActions,
  OrgPermissionMemberActions,
  OrgPermissionSubjects
} from "./permissions/org-permission-set";

// The kinds of actor an org's members can be. Managing each is its own permission subject.
export enum OrgMemberKind {
  User = "user",
  Identity = "identity",
  Group = "group"
}

type TMemberPermissions =
  | {
      subject: OrgPermissionSubjects.Member;
      read: OrgPermissionMemberActions;
      create: OrgPermissionMemberActions;
      edit: OrgPermissionMemberActions;
      delete: OrgPermissionMemberActions;
      grantPrivileges: OrgPermissionMemberActions;
    }
  | {
      subject: OrgPermissionSubjects.Identity;
      read: OrgPermissionIdentityActions;
      create: OrgPermissionIdentityActions;
      edit: OrgPermissionIdentityActions;
      delete: OrgPermissionIdentityActions;
      grantPrivileges: OrgPermissionIdentityActions;
    }
  | {
      subject: OrgPermissionSubjects.Groups;
      read: OrgPermissionGroupActions;
      create: OrgPermissionGroupActions;
      edit: OrgPermissionGroupActions;
      delete: OrgPermissionGroupActions;
      grantPrivileges: OrgPermissionGroupActions;
    };

const MEMBER_PERMISSIONS: Record<OrgMemberKind, TMemberPermissions> = {
  [OrgMemberKind.User]: {
    subject: OrgPermissionSubjects.Member,
    read: OrgPermissionMemberActions.Read,
    create: OrgPermissionMemberActions.Create,
    edit: OrgPermissionMemberActions.Edit,
    delete: OrgPermissionMemberActions.Delete,
    grantPrivileges: OrgPermissionMemberActions.GrantPrivileges
  },
  [OrgMemberKind.Identity]: {
    subject: OrgPermissionSubjects.Identity,
    read: OrgPermissionIdentityActions.Read,
    create: OrgPermissionIdentityActions.Create,
    edit: OrgPermissionIdentityActions.Edit,
    delete: OrgPermissionIdentityActions.Delete,
    grantPrivileges: OrgPermissionIdentityActions.GrantPrivileges
  },
  [OrgMemberKind.Group]: {
    subject: OrgPermissionSubjects.Groups,
    read: OrgPermissionGroupActions.Read,
    create: OrgPermissionGroupActions.Create,
    edit: OrgPermissionGroupActions.Edit,
    delete: OrgPermissionGroupActions.Delete,
    grantPrivileges: OrgPermissionGroupActions.GrantPrivileges
  }
};

// Every org role slug that isn't a custom role's. "custom" itself is only the marker a stored assignment carries.
const BUILT_IN_ORG_ROLES: readonly string[] = Object.values(OrgMembershipRole).filter(
  (role) => role !== OrgMembershipRole.Custom
);

type TOrgLevel = { orgId: string; rootOrgId: string };

// What an org's membership rules are: which permission manages each kind of member, which role slugs are the org's
// own, which role the org must keep held, and how groups cross between a root org and its sub-orgs.
export class OrgMemberRules {
  static permissionsFor(kind: OrgMemberKind): TMemberPermissions {
    return MEMBER_PERMISSIONS[kind];
  }

  static readonly builtInRoles = BUILT_IN_ORG_ROLES;

  // What an org's creator holds.
  static readonly creatorRole = OrgMembershipRole.Admin;

  static isBuiltInRole(slug: string): boolean {
    return BUILT_IN_ORG_ROLES.includes(slug);
  }

  // A no-access role grants nothing, so it never needs a privilege boundary check.
  static rolesNeedingBounds<T extends { role: string }>(roles: T[]): T[] {
    return roles.filter((role) => role.role !== OrgMembershipRole.NoAccess);
  }

  static readonly mustRetainRole = {
    role: OrgMembershipRole.Admin,
    refusal: "This action would leave the organization with no admin. Promote another user to admin first."
  };

  // The org must keep an active user holding admin, what Access Control checks under its last-admin lock.
  static retainAdminIn(orgId: string) {
    return { ...OrgMemberRules.mustRetainRole, scope: { scope: "org" as const, orgId } };
  }

  static isSubOrg({ orgId, rootOrgId }: TOrgLevel): boolean {
    return orgId !== rootOrgId;
  }

  // Groups belong to the root org; a sub-org only links them, so only a sub-org can hold a group membership it
  // didn't create the group for.
  static assertCanLinkGroups(org: TOrgLevel): void {
    if (!OrgMemberRules.isSubOrg(org)) {
      throw new RuleViolationError({
        message: "Organization membership cannot be created for groups in root organization"
      });
    }
  }

  static assertGroupIsLinkable(org: TOrgLevel, group: { orgId: string; name: string }): void {
    if (group.orgId === org.orgId) {
      throw new RuleViolationError({
        message: `Group '${group.name}' belongs to this organization. Only groups from the parent organization can be linked to it.`
      });
    }
  }

  static assertGroupIsUnlinkable(org: TOrgLevel, group: { orgId: string; name: string }): void {
    if (group.orgId === org.orgId) {
      throw new RuleViolationError({
        message: `Group '${group.name}' belongs to this organization and can't be unlinked from it. Delete the group instead.`
      });
    }
  }

  // A group of the org's root, linked into a sub-org.
  static isLinkedFromRoot(org: TOrgLevel, group: { orgId: string }): boolean {
    return OrgMemberRules.isSubOrg(org) && group.orgId !== org.orgId;
  }

  // A sub-org sees its own groups and its root org's.
  static isGroupVisible(org: TOrgLevel, group: { orgId: string }): boolean {
    return group.orgId === org.orgId || group.orgId === org.rootOrgId;
  }
}
