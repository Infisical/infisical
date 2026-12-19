import type { TActorContext } from "@app/domains/lib/actor-context";

import { OrgAiConfig, TOrgAiModel } from "../models/org-ai-config";
import { TOrgAiConfigService, TUpdateOrgAiConfigInput } from "../services/org-ai-config/service";

// orgId -> the org's AI model; an org missing from it has AI off. No permission checks.
export class FakeOrgAiConfigService implements TOrgAiConfigService {
  readonly models = new Map<string, TOrgAiModel>();

  readonly modelLookups: string[] = [];

  setModel(orgId: string, model: TOrgAiModel): this {
    this.models.set(orgId, model);
    return this;
  }

  async getOrgAiConfig(actor: TActorContext): Promise<TOrgAiModel | null> {
    return this.models.get(actor.org.id) ?? null;
  }

  async updateOrgAiConfig(
    { connectionId, model }: TUpdateOrgAiConfigInput,
    actor: TActorContext
  ): Promise<TOrgAiModel | null> {
    if (!connectionId) {
      this.models.delete(actor.org.id);
      return null;
    }
    OrgAiConfig.assertModelChosen(model);
    const updated = { connectionId, connectionName: `connection-${connectionId}`, model };
    this.models.set(actor.org.id, updated);
    return updated;
  }

  async getOrgAiModel(orgId: string): Promise<TOrgAiModel | null> {
    this.modelLookups.push(orgId);
    return this.models.get(orgId) ?? null;
  }
}
