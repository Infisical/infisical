import { useMemo } from "react";
import { Alert } from "@infisical/cipher/ui/alert";
import { Badge } from "@infisical/cipher/ui/badge";
import { Link } from "@infisical/cipher/ui/link";

import { OrgPermissionActions, OrgPermissionSubjects } from "@app/context";
import { ProjectType } from "@app/hooks/api/projects/types";
import type { TProjectTemplateLink } from "@app/hooks/api/projectTemplatesV2";
import { timeAgo } from "@app/lib/fn/date";

import { useOrgId, useOrgPermission } from "../access/permissions";
import { useV4Adapter } from "../data/adapters";
import { orgHref, useGo } from "../links";
import { productOf } from "../shell/navigation";

// What a linked project's template created is read-only in the project; the server refuses changes to it too.
export const useTemplateManaged = (projectId: string) => {
  const { data } = useV4Adapter("productSettings").useProjectTemplateLink(projectId, {
    enabled: Boolean(projectId)
  });
  return useMemo(() => {
    const link = data ?? null;
    const isIn = (ids: string[] | undefined) => (id: string | undefined) =>
      Boolean(id && ids?.includes(id));
    return {
      link,
      isEnvironment: isIn(link?.environmentIds),
      isRole: isIn(link?.roleIds),
      isMembership: isIn(link?.membershipIds),
      isIdentity: isIn(link?.identityIds),
      reason: link
        ? `Managed by ${link.templateName}. It's read-only here; ask a template admin to change it, or add your own.`
        : undefined
    };
  }, [data]);
};

export type TTemplateManaged = ReturnType<typeof useTemplateManaged>;

export const ManagedBadge = () => (
  <Badge tone="soft" icon="lock">
    Managed
  </Badge>
);

const templateHref = (orgId: string, type: ProjectType, templateId: string) => {
  const { slug } = productOf(type);
  return orgHref(
    orgId,
    type === ProjectType.SecretManager
      ? `/projects/${slug}/product-settings/project-templates-v2/${templateId}`
      : `/projects/product-settings/${slug}/project-templates-v2/${templateId}`
  );
};

export const TemplateManagedBanner = ({
  link,
  projectType
}: {
  link: TProjectTemplateLink | null;
  projectType: ProjectType;
}) => {
  const orgId = useOrgId();
  const go = useGo();
  const { permission } = useOrgPermission();
  if (!link) return null;
  const canReadTemplates = permission.can(
    OrgPermissionActions.Read,
    OrgPermissionSubjects.ProjectTemplates
  );
  return (
    <Alert
      tone="info"
      title={
        <>
          Managed by{" "}
          {canReadTemplates ? (
            <Link link={go.link(templateHref(orgId, projectType, link.templateId))}>
              {link.templateName}
            </Link>
          ) : (
            link.templateName
          )}{" "}
          · Applied {timeAgo(new Date(link.appliedAt), new Date())}
        </>
      }
    >
      Template items are read-only here. Anything you add is yours.
    </Alert>
  );
};
