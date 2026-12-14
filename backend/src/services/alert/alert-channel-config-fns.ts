import { z } from "zod";

import { BadRequestError } from "@app/lib/errors";

import { AlertChannelType, TAlertChannelDefinition } from "./alert-channel-types";
import { IResourceAlertProvider } from "./alert-types";
import { ALERT_CHANNEL_REGISTRY } from "./channels/alert-channel-registry";

export const getChannelDefinition = (channelType: string): TAlertChannelDefinition => {
  const definition = ALERT_CHANNEL_REGISTRY[channelType as AlertChannelType];
  if (!definition) throw new BadRequestError({ message: `Unknown channel type '${channelType}'` });
  return definition;
};

export const parseChannelConfig = (
  definition: Pick<TAlertChannelDefinition, "configSchema">,
  channelType: string,
  config: Record<string, unknown>
): Record<string, unknown> => {
  try {
    return definition.configSchema.parse(config) as Record<string, unknown>;
  } catch (err) {
    const detail = err instanceof z.ZodError ? err.issues.map((i) => i.message).join(", ") : null;
    throw new BadRequestError({
      message: detail ? `Invalid ${channelType} channel config: ${detail}` : `Invalid ${channelType} channel config`
    });
  }
};

export const assertChannelConfigsAllowed = (
  provider: Pick<IResourceAlertProvider, "allowsOneEmailToAllRecipients">,
  channels: { channelType: string; config?: Record<string, unknown> }[]
) => {
  if (provider.allowsOneEmailToAllRecipients) return;
  const grouped = channels.some(
    (channel) => channel.channelType === AlertChannelType.EMAIL && channel.config?.sendOneEmailToAllRecipients === true
  );
  if (grouped) {
    throw new BadRequestError({
      message:
        "This alert type sends a separate email to each recipient. Remove sendOneEmailToAllRecipients from the email channel config."
    });
  }
};

export const mergeChannelConfigWithStored = (
  channelType: string,
  incomingConfig: Record<string, unknown>,
  existingConfig: Record<string, unknown>
): Record<string, unknown> => {
  const definition = ALERT_CHANNEL_REGISTRY[channelType as AlertChannelType];
  if (!definition) return incomingConfig;

  definition.assertStoredSecretsReusable?.(incomingConfig, existingConfig);

  const merged: Record<string, unknown> = { ...incomingConfig };
  definition.secretFields.forEach((field) => {
    if (!(field in incomingConfig)) {
      if (existingConfig[field] != null) merged[field] = existingConfig[field];
      return;
    }
    const value = incomingConfig[field];
    if (value === "" || value === null || value === undefined) delete merged[field];
  });
  return merged;
};
