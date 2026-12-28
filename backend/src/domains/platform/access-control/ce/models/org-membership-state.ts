import { OrgMembershipStatus } from "@app/db/schemas";

// What an org membership's status and active flag allow. A row with no status (a group's or an identity's) is not an
// invitation.
export class OrgMembershipState {
  private constructor(
    private readonly status: string | null,
    private readonly active: boolean
  ) {}

  static of({ status, isActive }: { status: string | null; isActive: boolean }): OrgMembershipState {
    return new OrgMembershipState(status, isActive);
  }

  get isPendingInvitation(): boolean {
    return this.status === OrgMembershipStatus.Invited;
  }

  get isAccepted(): boolean {
    return this.status === OrgMembershipStatus.Accepted;
  }

  get allowsSignIn(): boolean {
    return this.active && !this.isPendingInvitation;
  }
}
