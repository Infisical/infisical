import { useEffect, useState } from "react";

import {
  CertificateManagementUpgradeIntent,
  PamUpgradeIntent,
  SecretScanningUpgradeIntent
} from "@app/components/license/UpgradeGate/upgrade-intents";
import { ProjectType } from "@app/hooks/api/projects/types";
import type { SubscriptionPlan } from "@app/hooks/api/subscriptions/types";

import { useV4Adapter } from "../data/adapters";
import { useUpgradeGate } from "../license/useUpgradeGate";

const productGates = {
  [ProjectType.SecretScanning]: {
    isGated: (subscription: SubscriptionPlan) => subscription.secretScanning === false,
    intent: SecretScanningUpgradeIntent,
    paywallKey: "secret-scanning.product-access"
  },
  [ProjectType.PAM]: {
    isGated: (subscription: SubscriptionPlan) => subscription.pam === false,
    intent: PamUpgradeIntent,
    paywallKey: "pam.product-access"
  },
  [ProjectType.CertificateManager]: {
    isGated: (subscription: SubscriptionPlan) => subscription.certManager === false,
    intent: CertificateManagementUpgradeIntent,
    paywallKey: "cert-manager.product-access"
  }
} as const;

/** Opens the product's upgrade gate once per visit to a product the org's plan lacks, as main's product layouts do. */
export const useProductUpgradeGate = (orgId: string, product?: ProjectType) => {
  const { data: subscription } = useV4Adapter("shell").useSubscription(orgId);
  const { openUpgradeGate, closeUpgradeGate, upgradeGate } = useUpgradeGate();
  const [gateProduct, setGateProduct] = useState<ProjectType>();
  const gate =
    product && product in productGates
      ? productGates[product as keyof typeof productGates]
      : undefined;
  const gatedProduct = gate && subscription && gate.isGated(subscription) ? product : undefined;

  useEffect(() => {
    if (!gateProduct || product === gateProduct) return;
    setGateProduct(undefined);
    closeUpgradeGate();
  }, [product, gateProduct, closeUpgradeGate]);

  useEffect(() => {
    if (!gatedProduct) return;
    const { intent, paywallKey } = productGates[gatedProduct as keyof typeof productGates];
    setGateProduct(gatedProduct);
    openUpgradeGate({ intent, paywallKey });
  }, [orgId, gatedProduct, openUpgradeGate]);

  return product === gateProduct ? upgradeGate : null;
};
