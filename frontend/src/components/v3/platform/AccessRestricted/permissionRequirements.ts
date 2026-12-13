import { ORG_PERMISSION_OBJECT } from "@app/pages/organization/RoleByIDPage/components/OrgRoleModifySection.utils";
import { PROJECT_PERMISSION_OBJECT } from "@app/pages/project/RoleDetailsBySlugPage/components/ProjectRoleModifySection.utils";

export type TAccessRestrictedRequirement = {
  action: string;
  subject: string;
  scope?: "org" | "project";
  labelled?: boolean;
};

// CASL allows non-string subjects (class refs, tagged objects), and permission gates are typed
// loosely enough to pass one through. Only render the requirement when both halves are printable.
export const toPermissionRequirement = (
  action: unknown,
  subject: unknown,
  scope?: TAccessRestrictedRequirement["scope"]
): TAccessRestrictedRequirement | undefined =>
  typeof action === "string" && typeof subject === "string"
    ? { action, subject, scope }
    : undefined;

type TPermissionConfig = {
  title: string;
  actions: readonly { value: string; label: string }[];
};

const configFor = ({ scope, subject }: TAccessRestrictedRequirement) => {
  const org = (ORG_PERMISSION_OBJECT as Record<string, TPermissionConfig | undefined>)[subject];
  const project = (PROJECT_PERMISSION_OBJECT as Record<string, TPermissionConfig | undefined>)[
    subject
  ];
  if (scope === "org") return org;
  if (scope === "project") return project;
  return project ?? org;
};

export const missingPermissionLabel = (requirement: TAccessRestrictedRequirement) => {
  if (requirement.labelled) return { action: requirement.action, subject: requirement.subject };
  const config = configFor(requirement);
  return {
    action:
      config?.actions.find((action) => action.value === requirement.action)?.label ??
      requirement.action,
    subject: config?.title ?? requirement.subject
  };
};

export const accessRestrictedCopy = (count: number) => {
  if (!count) return { title: "You don't have access", body: "Ask an admin for access." };
  if (count === 1)
    return { title: "You're one permission away", body: "Ask an admin to add it to your role." };
  return {
    title: `You're ${count} permissions away`,
    body: "Ask an admin to add them to your role."
  };
};
