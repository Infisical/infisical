import { ReadFrom } from "@app/domains/lib/data-access";
import { RuleViolationError } from "@app/domains/lib/errors";
import type { TPermissionCheck } from "@app/domains/platform/access-control/ce/module";
import {
  OrgPermissionActions,
  OrgPermissionSet,
  OrgPermissionSubjects
} from "@app/domains/platform/organizations/ce/module";
import {
  ChatMessage,
  TChatDeliveryService,
  TWorkflowIntegrationService,
  WorkflowIntegrationProvider
} from "@app/domains/platform/workflow-integrations/ce/module";
import { logger } from "@app/lib/logger";
import type { TSlackPayload } from "@app/lib/slack/slack-webhook";

import { AlertSlackMessage } from "../../../models/alert-slack-message";
import { AlertChannelType } from "../../../models/enums";
import {
  TAlertChannelCiphers,
  TAlertChannelSender,
  TAlertSlackMessageStore,
  TChannelSendInput,
  TChannelSendResult
} from "../../dependencies";
import { buildSlackPayload } from "../slack/slack-payload";
import {
  describeSlackPostError,
  SLACK_APP_LIMITS,
  SLACK_INTEGRATION_MISSING_MESSAGE,
  SlackAppChannelConfigSchema
} from "./slack-app-messages";

// Posts through one of the org's Slack app integrations, and keeps what it posted so a later event can edit it.
export class SlackAppChannelSender implements TAlertChannelSender {
  readonly channelType = AlertChannelType.SlackApp;

  readonly directed = false;

  readonly secretFields: string[] = [];

  readonly configSchema = SlackAppChannelConfigSchema;

  readonly requiredOrgPermission: { permission: TPermissionCheck<OrgPermissionSet>; message: string } = {
    permission: { action: OrgPermissionActions.Read, subject: OrgPermissionSubjects.Settings },
    message:
      "Posting through a Slack integration needs permission to read organization settings. Ask an organization admin, or use a Slack webhook URL instead."
  };

  constructor(
    private readonly chatDeliveryService: Pick<TChatDeliveryService, "post">,
    private readonly workflowIntegrationService: Pick<TWorkflowIntegrationService, "findInOrg">,
    private readonly ciphers: TAlertChannelCiphers,
    private readonly alertSlackMessageStore: Pick<TAlertSlackMessageStore, "create">
  ) {}

  async assertConfigInScope({ orgId, config }: { orgId: string; config: Record<string, unknown> }): Promise<void> {
    const { workflowIntegrationId } = SlackAppChannelConfigSchema.parse(config);
    // A replica can lag behind an integration that was connected moments ago.
    const slackIntegration = await this.workflowIntegrationService.findInOrg({
      orgId,
      id: workflowIntegrationId,
      provider: WorkflowIntegrationProvider.Slack,
      readFrom: ReadFrom.Primary
    });
    if (!slackIntegration) {
      throw new RuleViolationError({
        message: `Slack integration with ID '${workflowIntegrationId}' was not found in this organization`
      });
    }
  }

  // eslint-disable-next-line class-methods-use-this
  getWorkflowIntegrationId(config: Record<string, unknown>): string {
    return SlackAppChannelConfigSchema.parse(config).workflowIntegrationId;
  }

  async send(input: TChannelSendInput): Promise<TChannelSendResult> {
    const config = SlackAppChannelConfigSchema.parse(input.config);
    const { payload } = input;
    const message = buildSlackPayload(payload);
    const result = await this.chatDeliveryService.post({
      orgId: payload.alert.orgId,
      integrationId: config.workflowIntegrationId,
      message: ChatMessage.slack(message),
      channelIds: config.channels.map((channel) => channel.id),
      limits: SLACK_APP_LIMITS
    });
    if (result.integrationMissing) return { success: false, error: SLACK_INTEGRATION_MISSING_MESSAGE };

    const rememberMessage = this.messageRememberer(input, config.workflowIntegrationId, message);
    const nameOf = new Map(config.channels.map((channel) => [channel.id, channel.name]));
    const errors: string[] = [];
    for (const outcome of result.channels) {
      if (outcome.delivered) {
        // eslint-disable-next-line no-await-in-loop
        if (outcome.message?.messageId) await rememberMessage(outcome.message.channelId, outcome.message.messageId);
      } else {
        errors.push(
          describeSlackPostError(
            outcome.failure,
            outcome.providerError,
            nameOf.get(outcome.channelId) ?? outcome.channelId
          )
        );
      }
    }

    const error = [...new Set(errors)].join(" ");
    if (errors.length === config.channels.length) return { success: false, error };
    if (errors.length > 0) {
      logger.warn(
        `Alert Slack app channel had partial delivery failures [alertId=${payload.alert.id}] [channelId=${input.channel.id}]: ${error}`
      );
      return { success: true, error };
    }
    return { success: true };
  }

  // Encrypts the message once, with the org's key, for every Slack channel it reached.
  private messageRememberer(
    { channel, payload }: TChannelSendInput,
    workflowIntegrationId: string,
    message: TSlackPayload
  ) {
    const targetId = payload.resolvableTargetId;
    const { orgId, resourceType } = payload.alert;
    let encryptedMessage: Promise<Buffer> | undefined;

    return async (slackChannelId: string, messageTs: string) => {
      if (!targetId) return;
      try {
        encryptedMessage ??= this.ciphers.forScope({ orgId }).then((cipher) => cipher.encrypt(message));
        await this.alertSlackMessageStore.create(
          AlertSlackMessage.create({
            orgId,
            alertId: payload.alert.id,
            alertChannelId: channel.id,
            workflowIntegrationId,
            slackChannelId,
            messageTs,
            resourceType,
            targetId,
            encryptedMessage: await encryptedMessage
          })
        );
      } catch (err) {
        encryptedMessage = undefined;
        // The message is already posted; failing here would post it again on retry.
        logger.error(
          err,
          `Failed to store Slack alert message for a later update [alertId=${payload.alert.id}] [channelId=${channel.id}]`
        );
      }
    };
  }
}
