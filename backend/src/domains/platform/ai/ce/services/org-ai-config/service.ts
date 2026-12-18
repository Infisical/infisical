import type { TActorContext } from "@app/domains/lib/actor-context";
import { RuleViolationError } from "@app/domains/lib/errors";
import {
  AppConnectionProvider,
  TAnthropicConnection,
  TConnectionAccessService
} from "@app/domains/platform/app-connections/ce/module";
import {
  OrgPermissionActions,
  OrgPermissionSubjects,
  TOrganizationsService,
  TOrgPermissionService
} from "@app/domains/platform/organizations/ce/module";

import { OrgAiConfig, TOrgAiModel } from "../../models/org-ai-config";
import { TAiModelClient } from "../dependencies";

export type TUpdateOrgAiConfigInput = {
  connectionId: string | null;
  model: string | null;
};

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

  async getOrgAiConfig(actor: TActorContext): Promise<TOrgAiModel | null> {
    const permission = await this.orgPermissionService.getOrgPermission({
      actor
    });
    permission.assert({
      action: OrgPermissionActions.Read,
      subject: OrgPermissionSubjects.Settings
    });

    return this.getOrgAiModel(actor.org.id);
  }

  async updateOrgAiConfig(
    { connectionId, model }: TUpdateOrgAiConfigInput,
    actor: TActorContext
  ): Promise<TOrgAiModel | null> {
    const permission = await this.orgPermissionService.getOrgPermission({
      actor
    });
    permission.assert({
      action: OrgPermissionActions.Edit,
      subject: OrgPermissionSubjects.Settings
    });

    if (!connectionId) {
      await this.organizationsService.updateAiSettings(actor.org.id, {
        connectionId: null,
        model: null
      });
      return null;
    }

    OrgAiConfig.assertModelChosen(model);

    const summary = await this.connectionAccessService.findById(connectionId);
    OrgAiConfig.assertConnectionInOrg(connectionId, summary, actor.org.id);
    OrgAiConfig.assertOrgLevel(summary);

    const connection = await this.connectionAccessService.connect<TAnthropicConnection>(
      AppConnectionProvider.Anthropic,
      connectionId,
      actor
    );

    let models: { id: string }[];
    try {
      models = await this.aiModelClient.listModels(connection);
    } catch (error) {
      throw new RuleViolationError({
        message: `Couldn't check the model with Anthropic: ${this.aiModelClient.describeError(error).message}`
      });
    }

    const config = OrgAiConfig.choose({
      orgId: actor.org.id,
      // The id as the caller sent it, which the response and audit log echo back.
      connection: { id: connectionId, name: connection.name },
      model,
      offeredModelIds: models.map((candidate) => candidate.id)
    });
    await this.organizationsService.updateAiSettings(actor.org.id, config.toSettings());
    return config.toModel();
  }

  async getOrgAiModel(orgId: string): Promise<TOrgAiModel | null> {
    const settings = await this.organizationsService.findAiSettings(orgId);
    const connection =
      settings?.connectionId && settings.model
        ? await this.connectionAccessService.findById(settings.connectionId)
        : null;
    const config = OrgAiConfig.resolve({ orgId, settings, connection });
    return config?.toModel() ?? null;
  }
}
