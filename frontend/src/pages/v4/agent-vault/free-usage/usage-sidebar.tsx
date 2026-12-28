import type { SidebarProps } from "@infisical/cipher/ui/sidebar";
import { Gauge } from "lucide-react";

import type { TAgentVaultAccess } from "@app/hooks/api/agentVault/types";

import { useV4Adapter } from "../../data/adapters";
import { formatFreeUsageSummary } from "./free-usage-format";
import { FreeUsageMeter } from "./free-usage-meter";

const usageIndicator = (access: TAgentVaultAccess): SidebarProps["footerIndicator"] => {
  if (access.state === "limit-reached") return "bad";
  return access.warn ? "warn" : undefined;
};

export const useAgentVaultUsageSidebar = (
  orgId: string,
  isAgentVault: boolean
): Pick<SidebarProps, "footer" | "footerIcon" | "footerLabel" | "footerIndicator"> => {
  const { data: access } = useV4Adapter("agentVaultSettings").useAccess(orgId, isAgentVault);
  if (!isAgentVault || !access?.freeUsage) return {};
  return {
    footer: <FreeUsageMeter orgId={orgId} />,
    footerIcon: Gauge,
    footerIndicator: usageIndicator(access),
    footerLabel: `Free Agent Vault requests: ${formatFreeUsageSummary(access.freeUsage)}`
  };
};
