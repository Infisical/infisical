import { useState } from "react";
import { hueScope } from "@infisical/cipher/lib/hue";
import { CipherLink, type CipherLinkProps } from "@infisical/cipher/lib/link";
import { cn } from "@infisical/cipher/lib/utils";
import { Card, CardLink } from "@infisical/cipher/ui/card";
import { Halftone } from "@infisical/cipher/ui/halftone";
import { Icon } from "@infisical/cipher/ui/icon";
import { Item } from "@infisical/cipher/ui/item";
import { Grid, Inline, Stack } from "@infisical/cipher/ui/layout";
import { PageHeader } from "@infisical/cipher/ui/page-header";
import { RowButton } from "@infisical/cipher/ui/row-link";
import { Skeleton } from "@infisical/cipher/ui/skeleton";
import { SmallText } from "@infisical/cipher/ui/text";
import { TooltipProvider, TooltipText } from "@infisical/cipher/ui/tooltip";
import { useParams } from "@tanstack/react-router";
import { ArrowRightIcon } from "lucide-react";

import { PageTitle } from "@app/components/PageTitle";
import {
  OrgPermissionProjectActions,
  OrgPermissionSubjects
} from "@app/context/OrgPermissionContext/types";
import type { TOrgProductStats } from "@app/hooks/api/organization/types";
import { ProjectType } from "@app/hooks/api/projects/types";

import { useOrgPermission } from "../../access/permissions";
import { useCertManagerProjectId } from "../../cert-manager/components/certificate";
import { useV4Adapter, useV4Mode } from "../../data/adapters";
import { useV4Session } from "../../data/session/contract";
import { orgHref, v4Path } from "../../links";
import { RequestAccessDialog } from "../../RequestAccessAction";
import { productHome, productOf, products, projectBase } from "../../shell/navigation";
import { isPreviewProduct, PreviewBadge } from "../../shell/preview-badge";
import { useBlockedProducts, useHiddenProducts } from "../../shell/product-access";

import styles from "./ProjectsPage.module.css";

const useCertManagerRequestTarget = (orgId: string) => {
  const { projects } = useV4Session();
  const userProjects = useV4Adapter("projects").useUserProjects();
  const { permission } = useOrgPermission();
  const { projectId } = useCertManagerProjectId(orgId);
  if (!projectId || !userProjects.data || projects.some((project) => project.id === projectId))
    return undefined;
  if (!permission.can(OrgPermissionProjectActions.RequestAccess, OrgPermissionSubjects.Project))
    return undefined;
  return projectId;
};

const statsFor = (type: ProjectType, stats: TOrgProductStats): [number, string][] => {
  switch (type) {
    case ProjectType.SecretManager:
      return [
        [stats.secretManager.secretsCount, "secrets"],
        [stats.secretManager.environmentsCount, "environments"],
        [stats.secretManager.projectsCount, "projects"]
      ];
    case ProjectType.CertificateManager:
      return [
        [stats.certificateManager.certificatesCount, "certificates"],
        [stats.certificateManager.certificateAuthoritiesCount, "CAs"],
        [stats.certificateManager.signersCount, "signers"]
      ];
    case ProjectType.KMS:
      return [
        [stats.kms.keysCount, "keys"],
        [stats.kms.clientsCount, "clients"],
        [stats.kms.projectsCount, "projects"]
      ];
    case ProjectType.SecretScanning:
      return [
        [stats.secretScanning.dataSourcesCount, "data sources"],
        [stats.secretScanning.resourcesCount, "resources"],
        [stats.secretScanning.findingsCount, "findings"]
      ];
    case ProjectType.PAM:
      return [
        [stats.pam.accountsCount, "accounts"],
        [stats.pam.accountTemplatesCount, "account templates"],
        [stats.pam.foldersCount, "folders"]
      ];
    case ProjectType.AgentVault:
      return [
        [stats.agentVault.servicesCount, "services"],
        [stats.agentVault.skillsCount, "skills"],
        [stats.agentVault.projectsCount, "projects"]
      ];
    default:
      return [];
  }
};

const ProductStats = ({
  stats,
  link
}: {
  stats: [number, string][];
  link?: CipherLinkProps["link"];
}) => {
  const shown = stats.filter(([value]) => value > 0);
  if (!shown.length)
    return link ? (
      <CipherLink link={link} className={styles.setUp}>
        <Icon icon={ArrowRightIcon} size="var(--cipher-size-icon-small)" />
        Set up now
      </CipherLink>
    ) : null;
  return (
    <Inline gap={24}>
      {shown.map(([value, label]) => (
        <span key={label}>
          <strong>{value.toLocaleString()}</strong> {value === 1 ? label.replace(/s$/, "") : label}
        </span>
      ))}
    </Inline>
  );
};

export const ProjectsPage = () => {
  const { orgId } = useParams({ from: "/v4/organizations/$orgId" });
  const { organization, projects } = useV4Session();
  const { data: stats } = useV4Adapter("org").useProductStats(organization.id);
  const blocked = useBlockedProducts(orgId);
  const hidden = useHiddenProducts();
  const certManagerRequestTarget = useCertManagerRequestTarget(orgId);
  const [requestingCertManager, setRequestingCertManager] = useState(false);
  const shownProducts = products.filter((product) => !hidden.has(product.type));
  const demoProject =
    useV4Mode() === "demo"
      ? projects.find((project) => project.type === ProjectType.SecretManager)
      : undefined;
  return (
    <TooltipProvider>
      <Stack gap={32}>
        <PageTitle title="Projects" />
        <PageHeader
          title={`${organization.isSubOrganization ? "Sub-organization" : "Organization"} overview`}
        />
        {demoProject && (
          <Item
            asChild
            variant="outline"
            icon={productOf(demoProject.type).folder}
            title={demoProject.name}
            description={`Continue in ${productOf(demoProject.type).label}`}
            actions={<Icon name="chev-right" size={16} />}
          >
            <a href={orgHref(orgId, `${projectBase(demoProject.type, demoProject.id)}/overview`)}>
              {demoProject.name}
            </a>
          </Item>
        )}
        <Grid columns={2} gap={32}>
          {shownProducts.map((product) => {
            const link = {
              to: v4Path("/organizations/$orgId/$"),
              params: { orgId, _splat: productHome(product).slice(1) }
            };
            const requestsAccess =
              product.type === ProjectType.CertificateManager && Boolean(certManagerRequestTarget);
            const card = (
              <Card
                key={product.type}
                {...hueScope(product.hue)}
                variant="framed"
                footerPlacement="frame"
                className={cn(styles.productCard, blocked.has(product.type) && styles.blocked)}
                backdrop={<Halftone seed={product.type} tone="accent" ambient />}
                title={
                  <Stack gap={12} className={styles.productTitle}>
                    <Icon name={product.icon} size={40} motion="draw" />
                    <Inline gap={8} align="center">
                      {requestsAccess ? (
                        <RowButton glyph={false} onClick={() => setRequestingCertManager(true)}>
                          {product.label}
                        </RowButton>
                      ) : (
                        <CardLink disabled={blocked.has(product.type)} link={link}>
                          {product.label}
                        </CardLink>
                      )}
                      {isPreviewProduct(product.type) && <PreviewBadge type={product.type} />}
                    </Inline>
                  </Stack>
                }
                footer={
                  stats ? (
                    <ProductStats
                      stats={statsFor(product.type, stats)}
                      link={blocked.has(product.type) || requestsAccess ? undefined : link}
                    />
                  ) : (
                    <Skeleton width={240} height={12} />
                  )
                }
              >
                <SmallText>{product.blurb}</SmallText>
              </Card>
            );
            return blocked.has(product.type) ? (
              <TooltipText
                asChild
                key={product.type}
                content={`You don't have access to ${product.label}. Ask an organization admin for access.`}
              >
                {card}
              </TooltipText>
            ) : (
              card
            );
          })}
        </Grid>
      </Stack>
      <RequestAccessDialog
        project={
          requestingCertManager && certManagerRequestTarget
            ? {
                id: certManagerRequestTarget,
                name: productOf(ProjectType.CertificateManager).label,
                type: ProjectType.CertificateManager
              }
            : undefined
        }
        onOpenChange={() => setRequestingCertManager(false)}
      />
    </TooltipProvider>
  );
};
