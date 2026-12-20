import type { TConnectionAccessService } from "@app/domains/platform/app-connections/ce/module";
import type { TOrganizationsService } from "@app/domains/platform/organizations/ce/module";

import { OrgAiConfig, TOrgAiConfigRecord } from "../../models/org-ai-config";

// The org's AI model with no permission check. Null when AI is off or its connection no longer works.
export const findOrgAiModel = async (
  organizationsService: TOrganizationsService,
  connectionAccessService: TConnectionAccessService,
  orgId: string
): Promise<TOrgAiConfigRecord | null> => {
  const settings = await organizationsService.findAiSettings(orgId);
  const connectionId = OrgAiConfig.connectionIdToLoad(settings);
  const connection = connectionId ? await connectionAccessService.findById(connectionId) : null;
  return OrgAiConfig.resolve({ orgId, settings, connection })?.toJSON() ?? null;
};
