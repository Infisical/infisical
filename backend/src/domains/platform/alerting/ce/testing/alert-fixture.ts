import { randomBytes, randomUUID } from "node:crypto";

import { Alert } from "../models/alert";
import { AlertChannel } from "../models/alert-channel";
import { ChannelRecipients, TChannelRecipientRecord } from "../models/channel-recipients";
import { AlertChannelType, AlertPrincipalType, AlertTriggerType } from "../models/enums";

const suffix = () => randomUUID().slice(0, 8);

// Store queries that span every org (the scheduler, the resource id sweep) only see a test's own alerts under a
// resource type no other test uses.
export const uniqueResourceType = () => `test.${suffix()}`;

export const userRecipient = (userId: string = randomUUID()): TChannelRecipientRecord => ({
  principalType: AlertPrincipalType.User,
  principalId: userId
});

export const alertChannel = (input: {
  orgId: string;
  projectId?: string | null;
  name?: string;
  channelType?: AlertChannelType;
  enabled?: boolean;
  workflowIntegrationId?: string | null;
  recipients?: TChannelRecipientRecord[];
}): AlertChannel => {
  const channelType = input.channelType ?? AlertChannelType.Email;
  const recipients =
    input.recipients ?? (channelType === AlertChannelType.Email ? [userRecipient(), userRecipient()] : []);
  return AlertChannel.create({
    orgId: input.orgId,
    projectId: input.projectId ?? null,
    name: input.name ?? `channel-${suffix()}`,
    channelType,
    encryptedConfig: randomBytes(32),
    workflowIntegrationId: input.workflowIntegrationId ?? null,
    enabled: input.enabled,
    createdByActorId: randomUUID(),
    createdByActorType: "user",
    recipients: ChannelRecipients.restore(recipients)
  });
};

// For rows the model refuses to build but the table can hold, such as a webhook channel left with recipients.
export const restoredChannel = (channel: AlertChannel, recipients: TChannelRecipientRecord[]): AlertChannel =>
  AlertChannel.restore({ ...channel.toJSON(), recipients });

export const alert = (input: {
  orgId: string;
  channelIds: string[];
  projectId?: string | null;
  resourceType?: string;
  resourceId?: string | null;
  eventType?: string;
  triggerType?: AlertTriggerType;
  name?: string;
  description?: string | null;
  condition?: unknown;
  enabled?: boolean;
  createdByActorType?: string;
}): Alert =>
  Alert.create({
    orgId: input.orgId,
    projectId: input.projectId ?? null,
    resourceType: input.resourceType ?? uniqueResourceType(),
    resourceId: input.resourceId === undefined ? randomUUID() : input.resourceId,
    eventType: input.eventType ?? "test.event",
    triggerType: input.triggerType ?? AlertTriggerType.Event,
    name: input.name ?? `alert-${suffix()}`,
    description: input.description,
    condition: input.condition === undefined ? { alertBefore: "30d" } : input.condition,
    enabled: input.enabled,
    createdByActorId: randomUUID(),
    createdByActorType: input.createdByActorType ?? "user",
    channelIds: input.channelIds
  });
