import type { ReactNode } from "react";
import { Icon, type IconName } from "@infisical/cipher/ui/icon";
import { Link } from "@infisical/cipher/ui/link";
import { List, ListRow } from "@infisical/cipher/ui/list";
import { SmallText } from "@infisical/cipher/ui/text";

import { APP_CONNECTION_MAP } from "@app/helpers/appConnections";
import type { AppConnection } from "@app/hooks/api/appConnections/enums";
import { IdentityAuthMethod } from "@app/hooks/api/identities/enums";

import { useOrgId } from "../access/permissions";
import { ProviderIcon } from "../components/provider-icon";
import { providerOf } from "../components/provider-label";
import { useV4Adapter } from "../data/adapters";
import { orgHref, useGo, v4Path } from "../links";
import { Hint, HintCard } from "./hint-card";

export type ConnectedResource = {
  id: string;
  name: string;
  type: string;
  image?: string;
  icon: IconName;
  location: string;
  link: ReturnType<ReturnType<typeof useGo>["link"]>;
};

type PreviewRow = Omit<ConnectedResource, "link"> & { link?: ConnectedResource["link"] };

const PREVIEW_LIMIT = 5;

export const resourcesLabel = (count: number) => `${count} resource${count === 1 ? "" : "s"}`;

export const useGatewayResourceRows = (gatewayId: string) => {
  const orgId = useOrgId();
  const go = useGo();
  const { data: resources, isPending } = useV4Adapter("networking").useGatewayResources(gatewayId);
  const { data: certManagerInstance } = useV4Adapter("certificates").useInstanceState(orgId);
  const link = (path: string) => go.link(orgHref(orgId, path));

  const rows: ConnectedResource[] = resources
    ? [
        ...resources.appConnections.map((connection) => ({
          id: connection.id,
          name: connection.name,
          type: `App connection (${APP_CONNECTION_MAP[connection.app as AppConnection]?.name ?? connection.app})`,
          image: APP_CONNECTION_MAP[connection.app as AppConnection]?.image,
          icon: "cable" as const,
          location: connection.projectName ?? "Organization",
          link: link("/integrations")
        })),
        ...resources.dynamicSecrets.map((secret) => ({
          id: secret.id,
          name: secret.name,
          type: "Dynamic secret",
          icon: "key" as const,
          location: `${secret.projectName} (${secret.environmentSlug})`,
          link: {
            to: v4Path(
              "/organizations/$orgId/projects/secret-management/$projectId/overview"
            ) as never,
            params: { orgId, projectId: secret.projectId } as never,
            search: { environments: [secret.environmentSlug] } as never,
            disabled: false
          }
        })),
        ...resources.kubernetesAuths.map((auth) => ({
          id: auth.id,
          name: auth.identityName,
          type: "Kubernetes Auth",
          image: providerOf("identity-auth", IdentityAuthMethod.KUBERNETES_AUTH)?.image,
          icon: "machine" as const,
          location: "Organization",
          link: link(`/identities/${auth.identityId}`)
        })),
        ...(resources.pamAccounts ?? []).map((account) => ({
          id: account.id,
          name: account.name,
          type: `PAM account (${account.accountType})`,
          icon: "user-key" as const,
          location: account.folderName ?? "Organization",
          link: link(`/pam/accounts?accountId=${account.id}`)
        })),
        ...(resources.pamAccountTemplates ?? []).map((template) => ({
          id: template.id,
          name: template.name,
          type: `PAM account template (${template.type})`,
          icon: "file-key" as const,
          location: "Organization",
          link: link(`/pam/templates?templateId=${template.id}`)
        })),
        ...resources.pkiDiscoveryConfigs.map((config) => ({
          id: config.id,
          name: config.name,
          type: "PKI discovery",
          icon: "scan-search" as const,
          location: certManagerInstance?.isMultiInstance
            ? config.projectName
            : "Certificate Management",
          link: link(`/projects/cert-manager/${config.projectId}/discovery/${config.id}`)
        }))
      ]
    : [];

  return { rows, isPending };
};

export const ResourceMedia = ({
  resource
}: {
  resource: Pick<ConnectedResource, "image" | "icon">;
}) =>
  resource.image ? <ProviderIcon icon={resource.image} alt="" /> : <Icon name={resource.icon} />;

export const ConnectedResourcesPreview = ({
  count,
  rows,
  loading,
  more
}: {
  count: number;
  rows: PreviewRow[];
  loading: boolean;
  more: ReactNode;
}) => {
  const hidden = Math.max((loading ? count : rows.length) - PREVIEW_LIMIT, 0);
  return (
    <List
      label="Connected resources"
      title="Connected resources"
      action={more}
      variant="bare"
      size="sm"
      loading={loading}
      loadingRows={Math.min(count, PREVIEW_LIMIT)}
      footer={hidden > 0 ? <SmallText muted>{`and ${hidden} more`}</SmallText> : undefined}
    >
      {rows.slice(0, PREVIEW_LIMIT).map((row) => (
        <ListRow
          key={row.id}
          value={row.id}
          label={row.name}
          title={row.name}
          description={row.type}
          media={<ResourceMedia resource={row} />}
          link={row.link}
        />
      ))}
    </List>
  );
};

const GatewayResourcesPreview = ({ gatewayId, count }: { gatewayId: string; count: number }) => {
  const orgId = useOrgId();
  const go = useGo();
  const { rows, isPending } = useGatewayResourceRows(gatewayId);
  return (
    <ConnectedResourcesPreview
      count={count}
      rows={rows}
      loading={isPending}
      more={
        <Link link={go.link(orgHref(orgId, `/networking/gateways/${gatewayId}`))}>View all</Link>
      }
    />
  );
};

export const GatewayConnectedCell = ({
  gatewayId,
  count
}: {
  gatewayId: string;
  count: number;
}) => (
  <HintCard trigger={<Hint>{resourcesLabel(count)}</Hint>}>
    <GatewayResourcesPreview gatewayId={gatewayId} count={count} />
  </HintCard>
);
