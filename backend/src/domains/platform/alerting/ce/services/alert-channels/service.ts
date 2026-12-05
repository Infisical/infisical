import type { TActorContext } from "@app/domains/lib/actor-context";

import { AlertChannel } from "../../models/alert-channel";
import { ChannelRecipients } from "../../models/channel-recipients";
import { TAlertChannelInput, TAlertChannelView, TChannelRecipientInput } from "../alerts/service";
import { TAlertChannelCipher, TAlertRecipientScope } from "../dependencies";

// Where a channel write happens, and with which key its config is encrypted.
export type TChannelWriteScope = {
  actor: TActorContext;
  orgId: string;
  projectId: string | null;
  recipientScope: TAlertRecipientScope;
  cipher: TAlertChannelCipher;
};

// A checked change to one saved channel, applied with applyChange to the row as it is locked in the transaction,
// so a prune or integration delete that ran in between is not written back. Undefined leaves a field as it is.
export type TPreparedChannelChange = {
  channelId: string;
  name?: string;
  enabled?: boolean;
  // workflowIntegrationId undefined keeps the stored one: only a changed integration is checked and written.
  config?: { encryptedConfig: Buffer; workflowIntegrationId?: string | null };
  recipients?: ChannelRecipients;
};

// Checks and encrypts channel writes for the alert services. Every check runs before any transaction, in the legacy
// order: recipients fit the type, the config parses (stored secrets merged in on update), the actor may use it, it
// is in the org, then the recipients' types, duplicates, project-wide ids, email domains and scope.
export type TAlertChannelService = {
  // A new channel, not yet saved.
  prepareCreate(input: TAlertChannelInput, scope: TChannelWriteScope): Promise<AlertChannel>;
  // Throws RuleViolationError "Channel '<id>' is a <type> channel and its type cannot be changed to <type>".
  prepareChange(
    input: TAlertChannelInput,
    channel: AlertChannel,
    scope: TChannelWriteScope
  ): Promise<TPreparedChannelChange>;
  applyChange(channel: AlertChannel, change: TPreparedChannelChange): void;
  // An unchanged stored config was already allowed when it was saved, so renames and toggles skip the check.
  assertActorMayUseConfig(input: {
    actor: TActorContext;
    channelType: string;
    config: Record<string, unknown>;
    existingConfig?: Record<string, unknown>;
  }): Promise<void>;
  // Rejects users or groups outside the scope ("Some users are not members of the project: ...") and email
  // addresses off the org's verified domains.
  validateRecipients(
    orgId: string,
    scope: TAlertRecipientScope,
    recipients: TChannelRecipientInput[]
  ): Promise<ChannelRecipients>;
  // Config with secret fields replaced by has<Field> flags.
  toViews(channels: AlertChannel[], cipher: TAlertChannelCipher): TAlertChannelView[];
};
