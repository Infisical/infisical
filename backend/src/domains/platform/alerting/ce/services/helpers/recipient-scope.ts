import { TAlertRecipientScope, TResourceAlertProvider } from "../dependencies";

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
