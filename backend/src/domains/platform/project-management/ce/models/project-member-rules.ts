import { getAdminMemberOnlyProductLabel, ProjectMembershipRole, ProjectType } from "@app/db/schemas";
import { RuleViolationError } from "@app/domains/lib/errors";
import { TRetainRole } from "@app/domains/platform/access-control/ce/module";
import {
  ProjectPermissionGroupActions,
  ProjectPermissionIdentityActions,
  ProjectPermissionMemberActions,
  ProjectPermissionSub
} from "@app/domains/platform/projects/ce/module";

export enum ProjectMemberKind {
  User = "user",
  Identity = "identity",
  Group = "group"
}

type TKindRules = {
  subject: ProjectPermissionSub.Member | ProjectPermissionSub.Identity | ProjectPermissionSub.Groups;
  actions: {
    create: string;
    edit: string;
    delete: string;
    assignRole: string;
    grantPrivileges: string;
  };
  // How the kind is named in refusals: the bounds messages say "user project membership" and "more privileged member".
  label: "User" | "Identity" | "Group";
  membershipNoun: "user" | "identity" | "group";
  privilegedNoun: "member" | "identity" | "group";
};

const KIND_RULES: Record<ProjectMemberKind, TKindRules> = {
  [ProjectMemberKind.User]: {
    subject: ProjectPermissionSub.Member,
    actions: {
      create: ProjectPermissionMemberActions.Create,
      edit: ProjectPermissionMemberActions.Edit,
      delete: ProjectPermissionMemberActions.Delete,
      assignRole: ProjectPermissionMemberActions.AssignRole,
      grantPrivileges: ProjectPermissionMemberActions.GrantPrivileges
    },
    label: "User",
    membershipNoun: "user",
    privilegedNoun: "member"
  },
  [ProjectMemberKind.Identity]: {
    subject: ProjectPermissionSub.Identity,
    actions: {
      create: ProjectPermissionIdentityActions.Create,
      edit: ProjectPermissionIdentityActions.Edit,
      delete: ProjectPermissionIdentityActions.Delete,
      assignRole: ProjectPermissionIdentityActions.AssignRole,
      grantPrivileges: ProjectPermissionIdentityActions.GrantPrivileges
    },
    label: "Identity",
    membershipNoun: "identity",
    privilegedNoun: "identity"
  },
  [ProjectMemberKind.Group]: {
    subject: ProjectPermissionSub.Groups,
    actions: {
      create: ProjectPermissionGroupActions.Create,
      edit: ProjectPermissionGroupActions.Edit,
      delete: ProjectPermissionGroupActions.Delete,
      assignRole: ProjectPermissionGroupActions.AssignRole,
      grantPrivileges: ProjectPermissionGroupActions.GrantPrivileges
    },
    label: "Group",
    membershipNoun: "group",
    privilegedNoun: "group"
  }
};

const BUILT_IN_PROJECT_ROLES: readonly string[] = Object.values(ProjectMembershipRole);

// What a project decides about its members: the permission subject for each kind, which roles a product allows, and
// whether the project must keep an admin.
export class ProjectMemberRules {
  static readonly builtInRoles = BUILT_IN_PROJECT_ROLES;

  static of(kind: ProjectMemberKind): TKindRules {
    return KIND_RULES[kind];
  }

  // A no-access role grants nothing, so it never needs a privilege boundary check.
  static rolesNeedingBounds<T extends { role: string }>(roles: T[]): T[] {
    return roles.filter((role) => role.role !== ProjectMembershipRole.NoAccess);
  }

  // PAM and Agent Vault memberships hold exactly one role, admin or member: their routes write one and their member
  // lists read one.
  static assertProductAllowsRoles(projectType: string | null | undefined, roles: { role: string }[]): void {
    const label = getAdminMemberOnlyProductLabel(projectType);
    if (!label) return;
    if (roles.some((role) => role.role !== ProjectMembershipRole.Admin && role.role !== ProjectMembershipRole.Member)) {
      throw new RuleViolationError({ message: `${label} only supports Admin and Member roles.` });
    }
    if (roles.length > 1) {
      throw new RuleViolationError({ message: `${label} memberships hold a single role.` });
    }
  }

  // Only the admin-or-member products must keep an admin. An org holds many Agent Vault projects, so its refusal names
  // the project rather than the product.
  static retainAdminIn(project: { id: string; type?: string | null }): TRetainRole | undefined {
    const label = getAdminMemberOnlyProductLabel(project.type);
    if (!label) return undefined;
    const subject = project.type === ProjectType.AgentVault ? "This project" : label;
    return {
      role: ProjectMembershipRole.Admin,
      scope: { scope: "project", projectId: project.id },
      refusal: `${subject} must keep at least one admin`
    };
  }

  // Secrets Manager sells temporary access separately; other products include it.
  static temporaryAccessNeedsPlan(projectType: string | null | undefined): boolean {
    return projectType === ProjectType.SecretManager;
  }

  static keepsPermanentAdmin(roles: { role: string; isTemporary: boolean }[], isActive: boolean): boolean {
    return isActive && roles.some((role) => role.role === ProjectMembershipRole.Admin && !role.isTemporary);
  }
}
