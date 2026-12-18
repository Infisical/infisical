import type { TActorContext } from "@app/domains/lib/actor-context";
import type { TConnectionAccessService } from "@app/domains/platform/app-connections/ce/module";
import type { TOrganizationsService, TOrgPermissionService } from "@app/domains/platform/organizations/ce/module";

import { TOrgAiModel } from "../../models/org-ai-config";
import { TAiModelClient } from "../dependencies";

export type TUpdateOrgAiConfigInput = { connectionId: string | null; model: string | null };

export type TOrgAiConfigService = {
  // Needs the Settings Read permission. Null when AI is off.
  getOrgAiConfig(actor: TActorContext): Promise<TOrgAiModel | null>;
  // Needs Settings Edit, and Connect on the connection. A null connectionId turns AI off.
  updateOrgAiConfig(input: TUpdateOrgAiConfigInput, actor: TActorContext): Promise<TOrgAiModel | null>;
  // No permission check, for features that run the org's model. Null when AI is off or its connection no longer works.
  getOrgAiModel(orgId: string): Promise<TOrgAiModel | null>;
};

export class OrgAiConfigService implements TOrgAiConfigService {
  constructor(
    private readonly orgPermissionService: TOrgPermissionService,
    private readonly organizationsService: TOrganizationsService,
    private readonly connectionAccessService: TConnectionAccessService,
    private readonly aiModelClient: TAiModelClient
  ) {}

  async getOrgAiConfig(_actor: TActorContext): Promise<TOrgAiModel | null> {
    throw new Error("Not implemented");
  }

  async updateOrgAiConfig(_input: TUpdateOrgAiConfigInput, _actor: TActorContext): Promise<TOrgAiModel | null> {
    throw new Error("Not implemented");
  }

  async getOrgAiModel(_orgId: string): Promise<TOrgAiModel | null> {
    throw new Error("Not implemented");
  }
}
