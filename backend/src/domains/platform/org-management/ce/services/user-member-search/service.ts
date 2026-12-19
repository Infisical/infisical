import { AccessScope } from "@app/db/schemas";
import { Actor } from "@app/domains/lib/actor-context";
import { TMembershipService } from "@app/domains/platform/access-control/ce/module";
import { TUserService, User } from "@app/domains/platform/user-accounts/ce/module";
import { ActorType } from "@app/lib/auth/actor-types";

export type TUserMemberProfile = {
  id: string;
  email: string | null;
  username: string;
  firstName: string | null;
  lastName: string | null;
};

// An org's user members: users whose own org membership holds a role, in any status, active or not. Ghosts are left
// out. No permission check: the caller decides who may see members.
export type TUserMemberSearchService = {
  // Members whose first name, last name, username and email, joined by spaces, contain the search, ignoring case. Up
  // to limit of them, in no set order.
  searchUserMembers(input: { orgId: string; search: string; limit: number }): Promise<TUserMemberProfile[]>;
  // Null when the user isn't a member.
  findUserMember(input: { orgId: string; userId: string }): Promise<TUserMemberProfile | null>;
};

// Keeps each users read well under the bind limit for orgs with many members.
const USER_READ_BATCH = 1000;

const toProfile = (user: User): TUserMemberProfile => ({
  id: user.id,
  email: user.email,
  username: user.username,
  firstName: user.firstName,
  lastName: user.lastName
});

// Matches CONCAT_WS, which skips nulls but keeps empty strings.
const searchText = (user: User) =>
  [user.firstName, user.lastName, user.username, user.email]
    .filter((part) => part !== null)
    .join(" ")
    .toLowerCase();

// No one domain owns both the member and the name, so the org's members come from Access Control and their names from
// User Accounts, matched here.
export class UserMemberSearchService implements TUserMemberSearchService {
  constructor(
    private readonly membershipService: Pick<TMembershipService, "listMembers" | "getMember">,
    private readonly userService: Pick<TUserService, "listUsersByIds">
  ) {}

  async searchUserMembers({
    orgId,
    search,
    limit
  }: {
    orgId: string;
    search: string;
    limit: number;
  }): Promise<TUserMemberProfile[]> {
    const memberships = await this.membershipService.listMembers(
      { scope: AccessScope.Organization, orgId },
      { actorType: ActorType.USER }
    );
    const memberIds = memberships.filter((membership) => membership.roles.length).map(({ actor }) => actor.id);
    const needle = search.toLowerCase();
    const matches: TUserMemberProfile[] = [];
    for (let start = 0; start < memberIds.length && matches.length < limit; start += USER_READ_BATCH) {
      // Batches run in turn so the read stops once enough members match.
      // eslint-disable-next-line no-await-in-loop
      const users = await this.userService.listUsersByIds(memberIds.slice(start, start + USER_READ_BATCH));
      matches.push(...users.filter((user) => searchText(user).includes(needle)).map(toProfile));
    }
    return matches.slice(0, limit);
  }

  async findUserMember({ orgId, userId }: { orgId: string; userId: string }): Promise<TUserMemberProfile | null> {
    const membership = await this.membershipService.getMember(
      { scope: AccessScope.Organization, orgId },
      Actor.user(userId)
    );
    if (!membership?.roles.length) return null;
    const [user] = await this.userService.listUsersByIds([userId]);
    return user ? toProfile(user) : null;
  }
}
