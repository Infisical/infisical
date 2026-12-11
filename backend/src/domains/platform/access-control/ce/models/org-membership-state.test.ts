import { OrgMembershipStatus } from "@app/db/schemas";

import { OrgMembershipState } from "./org-membership-state";

describe("OrgMembershipState", () => {
  test.each([
    { status: OrgMembershipStatus.Invited, isActive: true, pending: true, accepted: false, signIn: false },
    { status: OrgMembershipStatus.Accepted, isActive: true, pending: false, accepted: true, signIn: true },
    { status: OrgMembershipStatus.Accepted, isActive: false, pending: false, accepted: true, signIn: false },
    { status: null, isActive: true, pending: false, accepted: false, signIn: true },
    { status: null, isActive: false, pending: false, accepted: false, signIn: false }
  ])(
    "should read status $status, active $isActive as pending $pending, accepted $accepted, sign-in $signIn",
    ({ status, isActive, pending, accepted, signIn }) => {
      // Action
      const state = OrgMembershipState.of({ status, isActive });

      // Assert
      expect([state.isPendingInvitation, state.isAccepted, state.allowsSignIn]).toEqual([pending, accepted, signIn]);
    }
  );
});
