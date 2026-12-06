import { TAddUserMemberInput, TOrgMembershipService } from "../services/org-membership/service";

const notExpected = (method: string) => async (): Promise<never> => {
  throw new Error(`FakeOrgMembershipService.${method} was called but the test did not set it`);
};

const withinNotExpected = (): never => {
  throw new Error("FakeOrgMembershipService.within was called but the test did not set it");
};

// Records each user add and adds every user it names, unless a test sets `addFailure`. Every other method throws until
// a test sets it.
export class FakeOrgMembershipService implements TOrgMembershipService {
  added: TAddUserMemberInput[] = [];

  addFailure: Error | null = null;

  addUserMember: TOrgMembershipService["addUserMember"] = async (input) => {
    this.added.push(input);
    if (this.addFailure) throw this.addFailure;
    return { addedUserIds: [...new Set(input.users.map(({ userId }) => userId))] };
  };

  addGroup: TOrgMembershipService["addGroup"] = notExpected("addGroup");

  updateGroup: TOrgMembershipService["updateGroup"] = notExpected("updateGroup");

  getGroup: TOrgMembershipService["getGroup"] = notExpected("getGroup");

  listGroups: TOrgMembershipService["listGroups"] = notExpected("listGroups");

  authorizeGroupUnlink: TOrgMembershipService["authorizeGroupUnlink"] = notExpected("authorizeGroupUnlink");

  authorizeUserUpdate: TOrgMembershipService["authorizeUserUpdate"] = notExpected("authorizeUserUpdate");

  authorizeUserRemoval: TOrgMembershipService["authorizeUserRemoval"] = notExpected("authorizeUserRemoval");

  authorizeIdentityAdd: TOrgMembershipService["authorizeIdentityAdd"] = notExpected("authorizeIdentityAdd");

  authorizeIdentityUpdate: TOrgMembershipService["authorizeIdentityUpdate"] = notExpected("authorizeIdentityUpdate");

  authorizeIdentityRemoval: TOrgMembershipService["authorizeIdentityRemoval"] = notExpected("authorizeIdentityRemoval");

  authorizeUserAdd: TOrgMembershipService["authorizeUserAdd"] = notExpected("authorizeUserAdd");

  within: TOrgMembershipService["within"] = withinNotExpected;
}
