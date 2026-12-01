import { v4 as uuidv4 } from "uuid";

import { ProjectMembershipRole, ProjectType } from "@app/db/schemas";
import { Grant, TPermissionRule } from "@app/domains/platform/access-control/ce/module";
import { logger } from "@app/lib/logger";

import { ProjectPermissionSet } from "./permissions/project-permission-set";
import {
  cryptographicOperatorPermissions,
  genericProjectRoles,
  projectAdminPermissions,
  projectMemberPermissions,
  projectNoAccessPermissions,
  projectViewerPermission
} from "./permissions/project-roles";

export type TProjectRule = TPermissionRule<ProjectPermissionSet>;

// Only products whose roles differ from the standard ones implement this; domains.ts hands them to Projects.
export type TProjectRoles = {
  readonly projectType: ProjectType;
  rulesFor(grant: Grant): TProjectRule[];
};

const NARROWED_ROLE_PROJECT_TYPES = new Set<string>([ProjectType.AgentVault]);
const NARROWED_ROLE_SLUGS = new Set<string>([ProjectMembershipRole.Admin, ProjectMembershipRole.Member]);

const ROLE_DESCRIPTIONS_BY_PROJECT_TYPE: Partial<Record<ProjectType, Record<string, string>>> = {
  [ProjectType.AgentVault]: {
    [ProjectMembershipRole.Admin]: "Full administrative access over this project",
    [ProjectMembershipRole.Member]: "Create sessions over the access bundles they're granted"
  },
  [ProjectType.SecretScanning]: {
    [ProjectMembershipRole.Admin]: "Full administrative access over secret scanning",
    [ProjectMembershipRole.Member]: "Limited read/write role in secret scanning",
    [ProjectMembershipRole.Viewer]: "Only read role in secret scanning",
    [ProjectMembershipRole.NoAccess]: "No access to any resources in secret scanning"
  }
};

// An unknown slug (say, a removed product's role) grants nothing instead of throwing, so the actor's other roles
// keep working.
export class StandardProjectRoles implements TProjectRoles {
  constructor(
    readonly projectType: ProjectType,
    private readonly builtInRoles: Record<string, TProjectRule[]>
  ) {}

  static generic(projectType: ProjectType): StandardProjectRoles {
    return new StandardProjectRoles(projectType, genericProjectRoles);
  }

  static predefinedFor({
    projectId,
    projectType,
    roleFilter
  }: {
    projectId: string;
    projectType: ProjectType;
    roleFilter?: ProjectMembershipRole;
  }) {
    const isNarrowed = NARROWED_ROLE_PROJECT_TYPES.has(projectType);
    const roleDescriptions = ROLE_DESCRIPTIONS_BY_PROJECT_TYPE[projectType];
    return [
      {
        id: uuidv4(),
        projectId,
        name: "Admin",
        slug: ProjectMembershipRole.Admin,
        permissions: projectAdminPermissions,
        description: "Full administrative access over a project",
        createdAt: new Date(),
        updatedAt: new Date()
      },
      {
        id: uuidv4(),
        projectId,
        name: "Member",
        slug: ProjectMembershipRole.Member,
        permissions: projectMemberPermissions,
        description: "Limited read/write role in a project",
        createdAt: new Date(),
        updatedAt: new Date()
      },
      {
        id: uuidv4(),
        projectId,
        name: "Cryptographic Operator",
        slug: ProjectMembershipRole.KmsCryptographicOperator,
        permissions: cryptographicOperatorPermissions,
        description: "Perform cryptographic operations, such as encryption and signing, in a project",
        createdAt: new Date(),
        updatedAt: new Date(),
        type: ProjectType.KMS
      },
      {
        id: uuidv4(),
        projectId,
        name: "Viewer",
        slug: ProjectMembershipRole.Viewer,
        permissions: projectViewerPermission,
        description: "Only read role in a project",
        createdAt: new Date(),
        updatedAt: new Date()
      },
      {
        id: uuidv4(),
        projectId,
        name: "No Access",
        slug: ProjectMembershipRole.NoAccess,
        permissions: projectNoAccessPermissions,
        description: "No access to any resources in the project",
        createdAt: new Date(),
        updatedAt: new Date()
      }
    ]
      .filter(
        ({ slug, type }) =>
          (type ? type === projectType : true) &&
          (!roleFilter || roleFilter === slug) &&
          (!isNarrowed || NARROWED_ROLE_SLUGS.has(slug))
      )
      .map((role) => (roleDescriptions?.[role.slug] ? { ...role, description: roleDescriptions[role.slug] } : role));
  }

  rulesFor(grant: Grant): TProjectRule[] {
    if (grant.isCustom()) return grant.customRules<TProjectRule>();
    const slug = grant.builtInSlug() as string;
    if (Object.hasOwn(this.builtInRoles, slug)) return this.builtInRoles[slug];
    // Only the server sets up the logger, tests and scripts run without it.
    logger?.warn(
      `Projects: unknown project role slug, granting no rules [role=${slug}] [projectType=${this.projectType}]`
    );
    return [];
  }
}
