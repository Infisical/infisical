import { z } from "zod";

import { RuleViolationError } from "@app/domains/lib/errors";

import { AlertChannelType } from "../../models/enums";
import { TAlertChannelSender, TAlertChannelSenders, TResourceAlertProvider } from "../dependencies";

export const requireChannelSender = (senders: TAlertChannelSenders, channelType: string): TAlertChannelSender => {
  const sender = (senders as Partial<Record<string, TAlertChannelSender>>)[channelType];
  if (!sender) throw new RuleViolationError({ message: `Unknown channel type '${channelType}'` });
  return sender;
};

export const parseChannelConfig = (
  sender: Pick<TAlertChannelSender, "configSchema">,
  channelType: string,
  config: Record<string, unknown>
): Record<string, unknown> => {
  try {
    return sender.configSchema.parse(config) as Record<string, unknown>;
  } catch (err) {
    const detail = err instanceof z.ZodError ? err.issues.map((issue) => issue.message).join(", ") : null;
    throw new RuleViolationError({
      message: detail ? `Invalid ${channelType} channel config: ${detail}` : `Invalid ${channelType} channel config`
    });
  }
};

// A secret field left out keeps its stored value; one sent empty clears it.
export const mergeChannelConfigWithStored = (
  sender: Pick<TAlertChannelSender, "secretFields" | "assertStoredSecretsReusable">,
  incomingConfig: Record<string, unknown>,
  storedConfig: Record<string, unknown>
): Record<string, unknown> => {
  sender.assertStoredSecretsReusable?.(incomingConfig, storedConfig);

  const merged: Record<string, unknown> = { ...incomingConfig };
  sender.secretFields.forEach((field) => {
    if (!(field in incomingConfig)) {
      if (storedConfig[field] != null) merged[field] = storedConfig[field];
      return;
    }
    const value = incomingConfig[field];
    if (value === "" || value === null || value === undefined) delete merged[field];
  });
  return merged;
};

export const assertChannelConfigsAllowed = (
  provider: Pick<TResourceAlertProvider, "allowsOneEmailToAllRecipients">,
  channels: { channelType: string; config?: Record<string, unknown> }[]
): void => {
  if (provider.allowsOneEmailToAllRecipients) return;
  const grouped = channels.some(
    (channel) => channel.channelType === AlertChannelType.Email && channel.config?.sendOneEmailToAllRecipients === true
  );
  if (grouped) {
    throw new RuleViolationError({
      message:
        "This alert type sends a separate email to each recipient. Remove sendOneEmailToAllRecipients from the email channel config."
    });
  }
};
