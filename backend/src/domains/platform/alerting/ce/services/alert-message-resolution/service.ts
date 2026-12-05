import { ReadFrom } from "@app/domains/lib/data-access";
import { TChatDeliveryService } from "@app/domains/platform/workflow-integrations/ce/module";
import { logger } from "@app/lib/logger";
import type { TSlackPayload } from "@app/lib/slack/slack-webhook";

import {
  SlackAppChannelConfigSchema,
  SlackMessageUpdateResult,
  updateSlackAppMessage
} from "../channels/slack-app/slack-app-messages";
import { buildResolvedSlackPayload } from "../channels/slack/slack-payload";
import {
  TAlertChannelCipher,
  TAlertChannelCiphers,
  TAlertSlackMessageStore,
  TAlertSlackMessageWithSource
} from "../dependencies";
import { TAlertProviderRegistry } from "../provider-registry/registry";

// Edits the Slack messages alerts posted about targets once those targets close (a request approved, denied,
// expired). Returns why each message it could not update failed; the caller retries through AlertMessageUpdateFailedEventV1.
export type TAlertMessageResolutionService = {
  resolveMessages(input: {
    orgId: string;
    projectId?: string | null;
    resourceType: string;
    targetIds: string[];
  }): Promise<string[]>;
};

export class AlertMessageResolutionService implements TAlertMessageResolutionService {
  constructor(
    private readonly registry: Pick<TAlertProviderRegistry, "get">,
    private readonly alertSlackMessageStore: Pick<TAlertSlackMessageStore, "listByTargets" | "deleteById">,
    private readonly ciphers: TAlertChannelCiphers,
    private readonly chatDeliveryService: Pick<TChatDeliveryService, "update">
  ) {}

  // Every message it could finish with is deleted.
  async resolveMessages({
    orgId,
    projectId,
    resourceType,
    targetIds
  }: {
    orgId: string;
    projectId?: string | null;
    resourceType: string;
    targetIds: string[];
  }): Promise<string[]> {
    const resolver = this.registry.get(resourceType)?.messageResolver;
    if (!resolver) return [];

    const messages = await this.alertSlackMessageStore.listByTargets(
      { orgId, resourceType, targetIds },
      { readFrom: ReadFrom.Primary }
    );
    if (messages.length === 0) return [];

    const resolutions = await resolver.resolveTargets({
      orgId,
      projectId,
      targetIds: [...new Set(messages.map(({ message }) => message.targetId))]
    });
    const orgCipher = await this.ciphers.forScope({ orgId });
    const stillPostsHere = this.destinationCheck(orgId);

    const errors: string[] = [];
    for (const stored of messages) {
      const { message } = stored;
      const resolution = resolutions.get(message.targetId);
      let postsHere: boolean | null = null;
      if (resolution) {
        try {
          // eslint-disable-next-line no-await-in-loop
          postsHere = await stillPostsHere(stored);
        } catch (err) {
          logger.error(err, `Failed to check where a closed Slack alert message posts [messageId=${message.id}]`);
          errors.push(`${message.slackChannelId}/${message.messageTs}: could not check the alert channel`);
        }
      }

      if (resolution && postsHere === false) {
        // eslint-disable-next-line no-await-in-loop
        await this.alertSlackMessageStore.deleteById(message.id);
      } else if (resolution && postsHere) {
        let original: TSlackPayload | null = null;
        try {
          original = orgCipher.decrypt(message.encryptedMessage) as unknown as TSlackPayload;
        } catch (err) {
          logger.error(err, `Failed to read a stored Slack alert message [messageId=${message.id}]`);
        }

        const update = original
          ? // eslint-disable-next-line no-await-in-loop -- one message at a time keeps us under Slack's per-workspace rate limit
            await updateSlackAppMessage(
              { chatDeliveryService: this.chatDeliveryService },
              {
                orgId,
                workflowIntegrationId: message.workflowIntegrationId,
                slackChannelId: message.slackChannelId,
                messageTs: message.messageTs,
                message: buildResolvedSlackPayload(original, resolution)
              }
            )
          : { result: SlackMessageUpdateResult.Gone, error: "unreadable stored message" };

        if (update.result === SlackMessageUpdateResult.Retry) {
          errors.push(`${message.slackChannelId}/${message.messageTs}: ${update.error ?? "unknown error"}`);
        } else {
          if (update.result === SlackMessageUpdateResult.Gone) {
            logger.warn(
              `Skipped updating a closed Slack alert message [messageId=${message.id}] [reason=${update.error ?? "unknown"}]`
            );
          }
          // eslint-disable-next-line no-await-in-loop
          await this.alertSlackMessageStore.deleteById(message.id);
        }
      }
    }
    return errors;
  }

  // An admin who removed this Slack channel from the alert stops seeing its updates, including reviewer comments.
  // Ciphers are cached per destination project for this run; a failed one is retried by the next message.
  private destinationCheck(orgId: string) {
    const destinationCiphers = new Map<string, Promise<TAlertChannelCipher>>();

    return async ({ message, source }: TAlertSlackMessageWithSource): Promise<boolean> => {
      // A message detached when its resource was deleted is checked against the config its alert had then.
      const detached = message.isDetached();
      if (!detached && (!source || !source.alertEnabled || !source.channelEnabled || !source.isMember)) return false;
      const encryptedConfig = detached ? message.detachedEncryptedConfig : source?.channelEncryptedConfig;
      const destinationProjectId = detached ? message.detachedProjectId : (source?.channelProjectId ?? null);
      if (!encryptedConfig) return false;

      const key = destinationProjectId ?? "";
      let destinationCipher = destinationCiphers.get(key);
      if (!destinationCipher) {
        destinationCipher = this.ciphers.forScope({ orgId, projectId: destinationProjectId }).catch((err: unknown) => {
          destinationCiphers.delete(key);
          throw err;
        });
        destinationCiphers.set(key, destinationCipher);
      }
      const config = SlackAppChannelConfigSchema.safeParse((await destinationCipher).decrypt(encryptedConfig));
      return (
        config.success &&
        config.data.workflowIntegrationId === message.workflowIntegrationId &&
        config.data.channels.some((channel) => channel.id === message.slackChannelId)
      );
    };
  }
}
