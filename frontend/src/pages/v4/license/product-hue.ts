import { ProjectType } from "@app/hooks/api/projects/types";

import { ORG_HUE, productOf } from "../shell/navigation";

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
