import { useMemo } from "react";
import { Link } from "@tanstack/react-router";
import { formatDistanceToNow } from "date-fns";
import { LockIcon } from "lucide-react";

import {
  Alert,
  AlertDescription,
  AlertTitle,
  Badge,
  Tooltip,
  TooltipContent,
  TooltipTrigger
} from "@app/components/v3";
import {
  OrgPermissionActions,
  OrgPermissionSubjects,
  useOrganization,
  useOrgPermission,
  useProject
} from "@app/context";
import { projectTypeToUrlSlug } from "@app/helpers/project";
import { useGetProjectTemplateLink } from "@app/hooks/api/projectTemplatesV2";

export const templateLockMessage = (templateName: string) =>
  `Managed by ${templateName}. It's read-only here; ask a template admin to change it, or add your own.`;

export const useProjectTemplateLink = () => {
  const { currentProject } = useProject();
  const { data: link } = useGetProjectTemplateLink(currentProject?.id ?? "");

  return useMemo(() => {
    const environmentIds = new Set(link?.environmentIds);
    const roleIds = new Set(link?.roleIds);
    const membershipIds = new Set(link?.membershipIds);
    const identityIds = new Set(link?.identityIds);
    return {
      link: link ?? null,
      lockMessage: link ? templateLockMessage(link.templateName) : "",
      isEnvironmentManaged: (id?: string) => Boolean(id && environmentIds.has(id)),
      isRoleManaged: (id?: string) => Boolean(id && roleIds.has(id)),
      isMembershipManaged: (id?: string) => Boolean(id && membershipIds.has(id)),
      isIdentityManaged: (id?: string) => Boolean(id && identityIds.has(id))
    };
  }, [link]);
};

export const ManagedBadge = ({ message }: { message: string }) => (
  <Tooltip>
    <TooltipTrigger asChild data-row-interactive>
      <Badge variant="neutral">
        <LockIcon />
        Managed
      </Badge>
    </TooltipTrigger>
    <TooltipContent className="max-w-xs">{message}</TooltipContent>
  </Tooltip>
);

export const ManagedByTemplateBanner = ({ className }: { className?: string }) => {
  const { currentOrg } = useOrganization();
  const { currentProject } = useProject();
  const { permission } = useOrgPermission();
  const { link } = useProjectTemplateLink();

  if (!link) return null;

  const canReadTemplates = permission.can(
    OrgPermissionActions.Read,
    OrgPermissionSubjects.ProjectTemplates
  );

  return (
    <Alert variant="info" className={className}>
      <AlertTitle>
        Managed by{" "}
        {canReadTemplates ? (
          <Link
            to="/organizations/$orgId/projects/product-settings/$type/project-templates-v2/$templateId"
            params={{
              orgId: currentOrg.id,
              type: projectTypeToUrlSlug(currentProject.type),
              templateId: link.templateId
            }}
            className="underline underline-offset-2"
          >
            {link.templateName}
          </Link>
        ) : (
          link.templateName
        )}{" "}
        · applied {formatDistanceToNow(new Date(link.appliedAt), { addSuffix: true })}
      </AlertTitle>
      <AlertDescription>
        Template items are read-only here. Anything you add is yours.
      </AlertDescription>
    </Alert>
  );
};
