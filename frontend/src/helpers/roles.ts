import { Project, ProjectType } from "@app/hooks/api/projects/types";
import { ProjectMembershipRole, TOrgRole } from "@app/hooks/api/roles/types";

export enum OrgMembershipRole {
  Admin = "admin",
  Member = "member",
  NoAccess = "no-access"
}

export const isCustomOrgRole = (slug: string) =>
  !Object.values(OrgMembershipRole).includes(slug as OrgMembershipRole);

export const isCustomProjectRole = (slug: string) =>
  !Object.values(ProjectMembershipRole).includes(slug as ProjectMembershipRole);

export const findOrgMembershipRole = (roles: TOrgRole[], roleIdOrSlug: string) =>
  isCustomOrgRole(roleIdOrSlug)
    ? roles.find((r) => r.id === roleIdOrSlug)
    : roles.find((r) => r.slug === roleIdOrSlug);

export const findProjectDefaultRole = <T extends { id: string; slug: string }>(
  roles: T[],
  project?: Pick<Project, "type" | "defaultMembershipRole">
) => {
  if (project?.type !== ProjectType.SecretManager) return undefined;
  const { defaultMembershipRole } = project;
  return isCustomProjectRole(defaultMembershipRole)
    ? roles.find((r) => r.id === defaultMembershipRole)
    : roles.find((r) => r.slug === defaultMembershipRole);
};

// PAM has no externally visible project, so the generic project role copy ("...over a project") does
// not apply. These describe the product roles in PAM's own terms.
export const PAM_PRODUCT_ROLE_OPTIONS = [
  {
    value: ProjectMembershipRole.Admin,
    label: "Admin",
    description:
      "Manage account templates, folders, and product access control. Access to individual accounts and folders is still granted per-resource."
  },
  {
    value: ProjectMembershipRole.Member,
    label: "Member",
    description: "Access limited to the folders and accounts they're granted."
  }
];

export const AGENT_VAULT_PRODUCT_ROLE_OPTIONS = [
  {
    value: ProjectMembershipRole.Admin,
    label: "Admin",
    description: "Full administrative access over this project"
  },
  {
    value: ProjectMembershipRole.Member,
    label: "Member",
    description: "Connect agents to the services and skills they're granted"
  }
];

export const IAC_PRODUCT_ROLE_OPTIONS = [
  {
    value: ProjectMembershipRole.Admin,
    label: "Admin",
    description: "Full administrative access over this project"
  },
  {
    value: ProjectMembershipRole.IacOperator,
    label: "Operator",
    description: "Start, confirm and cancel runs, and manage Terraform variables and state locks"
  },
  {
    value: ProjectMembershipRole.IacPlanner,
    label: "Planner",
    description: "Start plans and read their results, without applying them"
  },
  {
    value: ProjectMembershipRole.Viewer,
    label: "Viewer",
    description: "Read runs, state and settings"
  }
];

export const formatProjectRoleName = (role: string, customRoleName?: string) => {
  switch (role) {
    case ProjectMembershipRole.Admin:
      return "Admin";
    case ProjectMembershipRole.Member:
      return "Member";
    case ProjectMembershipRole.Viewer:
      return "Viewer";
    case ProjectMembershipRole.NoAccess:
      return "No Access";
    case ProjectMembershipRole.Custom:
      return customRoleName ?? role;
    case ProjectMembershipRole.KmsCryptographicOperator:
      return "Cryptographic Operator";
    case ProjectMembershipRole.IacOperator:
      return "Operator";
    case ProjectMembershipRole.IacPlanner:
      return "Planner";
    default:
      return role;
  }
};
