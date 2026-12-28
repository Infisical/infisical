import type { IncomingMessage, ServerResponse } from "node:http";

import { TActorContext } from "@app/domains/lib/actor-context";
import { ReadFrom } from "@app/domains/lib/data-access";
import { EntityNotFoundError, RuleViolationError } from "@app/domains/lib/errors";
import { TTransactionRunner } from "@app/domains/lib/transactions";
import { TInstanceConfigService } from "@app/domains/platform/instance-config-core/ce/module";
import { TKmsDataKeyService } from "@app/domains/platform/kms-core/ce/module";
import { TLicenseService } from "@app/domains/platform/license/ce/module";
import { OrgPermissionActions, TOrgPermissionService } from "@app/domains/platform/organizations/ce/module";

import { SlackSlashCommandReadiness, WorkflowIntegrationProvider } from "../../models/enums";
import { SlackInstallation } from "../../models/slack-installation";
import { WorkflowIntegration } from "../../models/workflow-integration";
import {
  TSlackAppCredentials,
  TSlackChannel,
  TSlackClient,
  TSlackOAuthInstall,
  TWorkflowIntegrationsStores,
  TWorkflowIntegrationStore
} from "../dependencies";
import {
  assertOrgSettingsPermission,
  assertWorkflowIntegrationWithinLimit,
  findIntegrationOfProvider,
  renameIntegration
} from "../helpers/integration-settings";
import { orgTokenCipher } from "../helpers/org-token-cipher";
import { isReturnPathInOrg, isSlackSlashCommandConfigured, slackInstallScopes } from "../helpers/slack-direct-messages";

// Travels through Slack inside the signed OAuth state and comes back with the install.
type TInstallMetadata = { id?: string; orgId: string; slug: string; description?: string; returnTo?: string };

// The metadata is ours (it is signed into the OAuth state), so a parse failure means no Infisical install.
const parseMetadata = (metadata: string | undefined): TInstallMetadata | null => {
  try {
    return metadata ? (JSON.parse(metadata) as TInstallMetadata) : null;
  } catch {
    return null;
  }
};

const slackNotFound = (id: string) => `Slack integration with ID ${id} not found`;
export type TSlackIntegrationConfig = { siteUrl: string | undefined; isCloud: boolean };

export type THandleSlackOAuthCallbackInput = {
  request: IncomingMessage;
  response: ServerResponse;
  // Sends the browser on once the install is handled: to the reinstall URL's return path, or the org's workflow
  // integration settings, or the site root when the install failed or its metadata named no org.
  redirect: (url: string) => Promise<void>;
};

export type TSlackIntegrationService = {
  getInstallUrl(input: { actor: TActorContext; slug: string; description?: string }): Promise<string>;
  // returnTo is kept only when it is a path in the integration's org.
  // With the integration it reinstalls, for the audit event.
  getReinstallUrl(input: {
    actor: TActorContext;
    id: string;
    returnTo?: string;
  }): Promise<{ url: string; integration: WorkflowIntegration }>;
  // Slack's redirect after an install: creates the integration, or reinstalls it when the URL came from
  // getReinstallUrl.
  handleOAuthCallback(input: THandleSlackOAuthCallbackInput): Promise<void>;
  list(input: { actor: TActorContext }): Promise<WorkflowIntegration[]>;
  getById(input: { actor: TActorContext; id: string }): Promise<WorkflowIntegration>;
  // getById's check with the "with ID" not-found message, for routes outside this domain that read about it.
  assertCanRead(input: { actor: TActorContext; id: string }): Promise<WorkflowIntegration>;
  listChannels(input: { actor: TActorContext; id: string }): Promise<TSlackChannel[]>;
  update(input: {
    actor: TActorContext;
    id: string;
    slug?: string;
    description?: string;
    slashCommandsEnabled?: boolean;
  }): Promise<WorkflowIntegration>;
  slashCommandsReadiness(integrations: WorkflowIntegration[]): Promise<Map<string, SlackSlashCommandReadiness>>;
  // Returns the integration as it was.
  delete(input: { actor: TActorContext; id: string }): Promise<WorkflowIntegration>;
};

export class SlackIntegrationService implements TSlackIntegrationService {
  constructor(
    private readonly transactionRunner: TTransactionRunner<TWorkflowIntegrationsStores>,
    private readonly workflowIntegrationStore: TWorkflowIntegrationStore,
    private readonly orgPermissionService: TOrgPermissionService,
    private readonly kmsDataKeyService: TKmsDataKeyService,
    private readonly instanceConfigService: TInstanceConfigService,
    private readonly slackClient: TSlackClient,
    private readonly licenseService: Pick<TLicenseService, "getResourceLimits">,
    private readonly config: TSlackIntegrationConfig
  ) {}

  async getInstallUrl({
    actor,
    slug,
    description
  }: {
    actor: TActorContext;
    slug: string;
    description?: string;
  }): Promise<string> {
    await assertOrgSettingsPermission(this.orgPermissionService, actor, OrgPermissionActions.Create);
    // Check here too so admins don't go through Slack consent just to get refused.
    await assertWorkflowIntegrationWithinLimit(
      await this.licenseService.getResourceLimits(actor.org.id),
      this.workflowIntegrationStore,
      actor.org.id,
      { readFrom: ReadFrom.Primary }
    );
    return this.installUrl(JSON.stringify({ slug, description, orgId: actor.org.id }));
  }

  async getReinstallUrl({
    actor,
    id,
    returnTo
  }: {
    actor: TActorContext;
    id: string;
    returnTo?: string;
  }): Promise<{ url: string; integration: WorkflowIntegration }> {
    const integration = await this.findSlack(id, slackNotFound(id));
    await this.assertPermission(actor, integration, OrgPermissionActions.Create);

    const url = await this.installUrl(
      JSON.stringify({
        id,
        orgId: integration.orgId,
        returnTo: isReturnPathInOrg(integration.orgId, returnTo) ? returnTo : undefined
      })
    );
    return { url, integration };
  }

  async handleOAuthCallback({ request, response, redirect }: THandleSlackOAuthCallbackInput) {
    const credentials = await this.credentials();
    const { siteUrl } = this.config;
    await this.slackClient.handleOAuthCallback({
      credentials,
      request,
      response,
      onInstall: (install) => this.storeInstall(install),
      onSuccess: (metadata) => {
        const parsed = parseMetadata(metadata);
        const orgId = parsed?.orgId;
        if (!orgId) return redirect(siteUrl as string);
        return redirect(
          isReturnPathInOrg(orgId, parsed?.returnTo)
            ? `${siteUrl}${parsed?.returnTo}`
            : `${siteUrl}/organizations/${orgId}/settings?selectedTab=workflow-integrations`
        );
      },
      onFailure: () => redirect(siteUrl as string)
    });
  }

  async list({ actor }: { actor: TActorContext }): Promise<WorkflowIntegration[]> {
    await assertOrgSettingsPermission(this.orgPermissionService, actor, OrgPermissionActions.Create);
    return this.workflowIntegrationStore.listByOrg(actor.org.id, { provider: WorkflowIntegrationProvider.Slack });
  }

  async getById({ actor, id }: { actor: TActorContext; id: string }): Promise<WorkflowIntegration> {
    const integration = await this.findSlack(id, "Slack integration not found.");
    await this.assertPermission(actor, integration, OrgPermissionActions.Read);
    return integration;
  }

  async assertCanRead({ actor, id }: { actor: TActorContext; id: string }): Promise<WorkflowIntegration> {
    const integration = await this.findSlack(id, slackNotFound(id));
    await this.assertPermission(actor, integration, OrgPermissionActions.Read);
    return integration;
  }

  async listChannels({ actor, id }: { actor: TActorContext; id: string }): Promise<TSlackChannel[]> {
    const integration = await this.assertCanRead({ actor, id });
    const cipher = await orgTokenCipher(this.kmsDataKeyService, integration.orgId);
    return this.slackClient.listChannels(cipher.decrypt(integration.slackInstallation().encryptedBotAccessToken));
  }

  async update({
    actor,
    id,
    slug,
    description,
    slashCommandsEnabled
  }: {
    actor: TActorContext;
    id: string;
    slug?: string;
    description?: string;
    slashCommandsEnabled?: boolean;
  }): Promise<WorkflowIntegration> {
    const integration = await this.findSlack(id, slackNotFound(id));
    await this.assertPermission(actor, integration, OrgPermissionActions.Edit);

    if (slashCommandsEnabled && !(await isSlackSlashCommandConfigured(this.instanceConfigService))) {
      throw new RuleViolationError({
        message:
          "Slash commands aren't set up on this instance yet. Ask your instance admin to add the /infisical command to the Slack app."
      });
    }

    return this.transactionRunner.run(async ({ stores }) => {
      const renamed = await renameIntegration(stores, { id, slug, description, notFoundMessage: slackNotFound(id) });
      if (slashCommandsEnabled === undefined) return renamed;
      renamed.changeSlashCommands(slashCommandsEnabled);
      await stores.workflowIntegrationStore.save(renamed);
      return renamed;
    });
  }

  async slashCommandsReadiness(integrations: WorkflowIntegration[]): Promise<Map<string, SlackSlashCommandReadiness>> {
    const configured = await isSlackSlashCommandConfigured(this.instanceConfigService);
    return new Map(
      integrations.map((integration) => {
        if (!configured) return [integration.id, SlackSlashCommandReadiness.InstanceNotConfigured];
        if (integration.slackInstallation().canReceiveCommands()) {
          return [integration.id, SlackSlashCommandReadiness.Ready];
        }
        return [integration.id, SlackSlashCommandReadiness.NeedsReconnect];
      })
    );
  }

  async delete({ actor, id }: { actor: TActorContext; id: string }): Promise<WorkflowIntegration> {
    const integration = await this.findSlack(id, slackNotFound(id));
    await this.assertPermission(actor, integration, OrgPermissionActions.Delete);

    await this.transactionRunner.run(({ stores }) => stores.workflowIntegrationStore.delete(id));
    return integration;
  }

  private async storeInstall(install: TSlackOAuthInstall): Promise<void> {
    if (install.isEnterpriseInstall) {
      throw new RuleViolationError({ message: "Enterprise not yet supported" });
    }
    const metadata = parseMetadata(install.metadata);
    if (!metadata) throw new RuleViolationError({ message: "The Slack install did not come from Infisical" });

    const cipher = await orgTokenCipher(this.kmsDataKeyService, metadata.orgId);
    const installation = SlackInstallation.restore({
      teamId: install.teamId,
      teamName: install.teamName,
      slackUserId: install.slackUserId,
      slackAppId: install.slackAppId,
      slackBotId: install.slackBotId,
      slackBotUserId: install.slackBotUserId,
      botScopes: install.botScopes,
      encryptedBotAccessToken: cipher.encrypt(install.botAccessToken),
      slashCommandsEnabled: false
    });

    const reinstallId = metadata.id;
    if (reinstallId) {
      await this.transactionRunner.run(async ({ stores }) => {
        const current = await stores.workflowIntegrationStore.findByIdForUpdate(reinstallId);
        if (!current?.belongsTo(metadata.orgId, WorkflowIntegrationProvider.Slack)) {
          throw new EntityNotFoundError({ message: slackNotFound(reinstallId) });
        }
        current.reinstallSlack(installation);
        await stores.workflowIntegrationStore.save(current);
      });
      return;
    }

    const integration = WorkflowIntegration.createSlack({
      orgId: metadata.orgId,
      slug: metadata.slug,
      description: metadata.description,
      installation
    });
    // Slack already installed the app, so allow one over the cap to keep an install that raced in during consent.
    // Install URLs reserve nothing, so without this check every URL minted under the cap would still be redeemable.
    const limits = await this.licenseService.getResourceLimits(metadata.orgId);
    await this.transactionRunner.run(async ({ stores }) => {
      await assertWorkflowIntegrationWithinLimit(limits, stores.workflowIntegrationStore, metadata.orgId, {
        allowOneOver: true
      });
      await stores.workflowIntegrationStore.create(integration);
    });
  }

  private async installUrl(metadata: string): Promise<string> {
    const credentials = await this.credentials();
    return this.slackClient.generateInstallUrl({
      credentials,
      scopes: await slackInstallScopes(this.instanceConfigService),
      metadata,
      redirectUri: this.redirectUri()
    });
  }

  private async credentials(): Promise<TSlackAppCredentials> {
    const { clientId, clientSecret } = await this.instanceConfigService.getSlackCredentials();
    if (!clientId || !clientSecret) {
      throw new RuleViolationError({
        message: `Invalid Slack configuration. ${
          this.config.isCloud
            ? "Please contact the Infisical team."
            : "Contact your instance admin to setup Slack integration in the Admin settings. Your configuration is missing Slack client ID and secret."
        }`
      });
    }
    return { clientId, clientSecret };
  }

  private redirectUri(): string {
    return `${this.config.siteUrl}/api/v1/workflow-integrations/slack/oauth_redirect`;
  }

  private findSlack(id: string, notFoundMessage: string): Promise<WorkflowIntegration> {
    return findIntegrationOfProvider(
      this.workflowIntegrationStore,
      id,
      WorkflowIntegrationProvider.Slack,
      notFoundMessage
    );
  }

  private assertPermission(actor: TActorContext, integration: WorkflowIntegration, action: OrgPermissionActions) {
    return assertOrgSettingsPermission(this.orgPermissionService, actor, action, integration.orgId);
  }
}
