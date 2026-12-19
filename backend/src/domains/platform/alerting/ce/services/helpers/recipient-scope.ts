import { chunkArray } from "@app/lib/fn";

import { MAX_RECIPIENTS_PER_MESSAGE } from "../../models/enums";
import { TAlertRecipient, TAlertRecipientScope, TResourceAlertProvider } from "../dependencies";

// An org-scoped provider's recipients are checked against the org even on a project alert.
export const recipientScopeOf = (
  provider: Pick<TResourceAlertProvider, "recipientPolicy" | "findApprovers">,
  projectId?: string | null
): TAlertRecipientScope => ({
  projectId: provider.recipientPolicy?.atOrgScope ? null : (projectId ?? null),
  allowEmailAddresses: Boolean(provider.recipientPolicy?.allowEmailAddresses),
  allowProjectAdmins: Boolean(provider.recipientPolicy?.allowProjectAdmins),
  allowApprovers: Boolean(provider.findApprovers)
});

export const getRecipientBatches = (
  config: Record<string, unknown>,
  recipients: TAlertRecipient[]
): TAlertRecipient[][] =>
  config.sendOneEmailToAllRecipients === true
    ? chunkArray(recipients, MAX_RECIPIENTS_PER_MESSAGE)
    : recipients.map((recipient) => [recipient]);
