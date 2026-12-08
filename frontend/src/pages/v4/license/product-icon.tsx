import { Icon, type IconName } from "@infisical/cipher/ui/icon";

import type { BillingCatalogProduct } from "@app/hooks/api/billing/types";
import { ProjectType } from "@app/hooks/api/projects/types";

import { useOrgId } from "../access/permissions";
import { useV4Adapter } from "../data/adapters";
import { ORG_HUE, productOf } from "../shell/navigation";

const PRODUCT_ICONS: Record<string, IconName> = {
  secrets_manager: "key",
  secrets_management: "key",
  legacy_secret_management: "key",
  cert_management: "cert",
  pam: "terminal-key",
  kms: "keyhole",
  secret_scanning: "scan-key",
  agent_vault: "agent-lock"
};

const PRODUCT_TYPES: Record<string, ProjectType> = {
  secrets_manager: ProjectType.SecretManager,
  secrets_management: ProjectType.SecretManager,
  legacy_secret_management: ProjectType.SecretManager,
  cert_management: ProjectType.CertificateManager,
  pam: ProjectType.PAM,
  kms: ProjectType.KMS,
  secret_scanning: ProjectType.SecretScanning,
  agent_vault: ProjectType.AgentVault
};

export const productHue = (productId?: string) => {
  const type = productId ? PRODUCT_TYPES[productId] : undefined;
  return type ? productOf(type).hue : ORG_HUE;
};

export const productLabel = (productId: string) => {
  const type = PRODUCT_TYPES[productId];
  return type ? productOf(type).label : undefined;
};

export const productIconName = (product: Pick<BillingCatalogProduct, "id">): IconName =>
  PRODUCT_ICONS[product.id] ?? "apps";

export const ProductIcon = ({
  product,
  size = 16
}: {
  product: Pick<BillingCatalogProduct, "id" | "name">;
  size?: number;
}) => <Icon name={productIconName(product)} size={size} />;

export const useBillingSubscription = () => {
  const orgId = useOrgId();
  const { data } = useV4Adapter("billing").useSubscription(orgId);
  return data;
};
