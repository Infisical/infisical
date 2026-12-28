import { TAddUserMemberInput, TOrgUserMembershipService } from "../services/org-user-memberships/service";

const notExpected = (method: string) => async (): Promise<never> => {
  throw new Error(`FakeOrgUserMembershipService.${method} was called but the test did not set it`);
};

const withinNotExpected = (): never => {
  throw new Error("FakeOrgUserMembershipService.within was called but the test did not set it");
};

// Records each user add and adds every user it names, unless a test sets `addFailure`. Every other method throws until
// a test sets it.
export class FakeOrgUserMembershipService implements TOrgUserMembershipService {
  added: TAddUserMemberInput[] = [];

  addFailure: Error | null = null;

  addUserMember: TOrgUserMembershipService["addUserMember"] = async (input) => {
    this.added.push(input);
    if (this.addFailure) throw this.addFailure;
    return { addedUserIds: [...new Set(input.users.map(({ userId }) => userId))] };
  };

  authorizeUserAdd: TOrgUserMembershipService["authorizeUserAdd"] = notExpected("authorizeUserAdd");

  authorizeUserUpdate: TOrgUserMembershipService["authorizeUserUpdate"] = notExpected("authorizeUserUpdate");

  authorizeUserRemoval: TOrgUserMembershipService["authorizeUserRemoval"] = notExpected("authorizeUserRemoval");

  within: TOrgUserMembershipService["within"] = withinNotExpected;
}
