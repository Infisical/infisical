import { OrgMembershipStatus } from "@app/db/schemas";
import { TOrgUserMembershipService } from "@app/domains/platform/organizations/ce/module";
import {
  TExternalAccountResolution,
  TFederatedAccountService,
  TResolveExternalAccountInput,
  withSignInAudits
} from "@app/domains/platform/user-accounts/ce/module";

// The org membership a provisioned account gets once User Accounts has resolved it.
export type TAccountAdmission = {
  orgId: string;
  status: OrgMembershipStatus;
  // Refuses a membership the user already holds that is inactive, rather than leaving it as it is.
  refuseInactive: boolean;
  // The provisioning method a new membership is checked against the plan's seats as; null checks nothing.
  seatCheck: string | null;
  inviteEmail?: string;
  // Replaces the user's org attributes; undefined leaves them alone.
  attributes?: { key: string; value: string }[];
  // False admits a new member deactivated; an existing membership keeps its state.
  isActive?: boolean;
};

// User Accounts writes the user and alias in its transaction, then Org Core adds the membership in its own. A failed add
// leaves the user and alias, so the next sign-in takes the aliased path, which seat-checks and admits again; audits of
// what committed first ride on the error. A stale alias's account gets no membership.
export const resolveAndAdmitExternalAccount = async (
  {
    federatedAccountService,
    orgUserMembershipService
  }: {
    federatedAccountService: TFederatedAccountService;
    orgUserMembershipService: TOrgUserMembershipService;
  },
  input: TResolveExternalAccountInput,
  admission: TAccountAdmission | undefined
): Promise<TExternalAccountResolution & { isNewMembership: boolean }> => {
  const resolved = await federatedAccountService.resolveExternalAccount(input);
  if (!admission || (resolved.isStale && input.skipWritesWhenStale)) return { ...resolved, isNewMembership: false };
  const { orgId, status, refuseInactive, seatCheck, inviteEmail, attributes, isActive } = admission;
  let addedUserIds: string[];
  try {
    ({ addedUserIds } = await orgUserMembershipService.addUserMember({
      orgId,
      users: [{ userId: resolved.user.id, inviteEmail }],
      status,
      refuseInactive,
      seatCheckVia: seatCheck ?? undefined,
      attributes,
      isActive
    }));
  } catch (error) {
    throw withSignInAudits(error, resolved.audits);
  }
  return { ...resolved, isNewMembership: addedUserIds.includes(resolved.user.id) };
};
