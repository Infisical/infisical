import { ProjectMembershipRole } from "@app/db/schemas";
import { TRetainRole } from "@app/domains/platform/access-control/ce/module";
import {
  ProjectPermissionGroupActions,
  ProjectPermissionIdentityActions,
  ProjectPermissionMemberActions,
  ProjectPermissionSub
} from "@app/domains/platform/projects/ce/module";

import { ProjectProductPolicy } from "./project-product-policies";

export enum ProjectMemberKind {
  User = "user",
  Identity = "identity",
  Group = "group"
}

export type TProjectMemberActions = {
  create: string;
  edit: string;
  delete: string;
  assignRole: string;
  grantPrivileges: string;
};

const BUILT_IN_PROJECT_ROLES: readonly string[] = Object.values(ProjectMembershipRole);

export class ProjectMemberRules {
  static readonly builtInRoles = BUILT_IN_PROJECT_ROLES;

  private constructor(
    readonly subject: ProjectPermissionSub.Member | ProjectPermissionSub.Identity | ProjectPermissionSub.Groups,
    readonly actions: TProjectMemberActions,
    readonly label: "User" | "Identity" | "Group",
    readonly membershipNoun: "user" | "identity" | "group",
    readonly privilegedNoun: "member" | "identity" | "group"
  ) {}

  private static readonly byKind: Record<ProjectMemberKind, ProjectMemberRules> = {
    [ProjectMemberKind.User]: new ProjectMemberRules(
      ProjectPermissionSub.Member,
      {
        create: ProjectPermissionMemberActions.Create,
        edit: ProjectPermissionMemberActions.Edit,
        delete: ProjectPermissionMemberActions.Delete,
        assignRole: ProjectPermissionMemberActions.AssignRole,
        grantPrivileges: ProjectPermissionMemberActions.GrantPrivileges
      },
      "User",
      "user",
      "member"
    ),
    [ProjectMemberKind.Identity]: new ProjectMemberRules(
      ProjectPermissionSub.Identity,
      {
        create: ProjectPermissionIdentityActions.Create,
        edit: ProjectPermissionIdentityActions.Edit,
        delete: ProjectPermissionIdentityActions.Delete,
        assignRole: ProjectPermissionIdentityActions.AssignRole,
        grantPrivileges: ProjectPermissionIdentityActions.GrantPrivileges
      },
      "Identity",
      "identity",
      "identity"
    ),
    [ProjectMemberKind.Group]: new ProjectMemberRules(
      ProjectPermissionSub.Groups,
      {
        create: ProjectPermissionGroupActions.Create,
        edit: ProjectPermissionGroupActions.Edit,
        delete: ProjectPermissionGroupActions.Delete,
        assignRole: ProjectPermissionGroupActions.AssignRole,
        grantPrivileges: ProjectPermissionGroupActions.GrantPrivileges
      },
      "Group",
      "group",
      "group"
    )
  };

  static of(kind: ProjectMemberKind): ProjectMemberRules {
    return ProjectMemberRules.byKind[kind];
  }

  // No-access grants nothing, so it skips the privilege boundary check.
  static rolesNeedingBounds<T extends { role: string }>(roles: T[]): T[] {
    return roles.filter((role) => role.role !== ProjectMembershipRole.NoAccess);
  }

  static retainAdminIn(project: { id: string; type?: string | null }): TRetainRole | undefined {
    return ProjectProductPolicy.forType(project.type).retainAdminIn(project.id);
  }
}
