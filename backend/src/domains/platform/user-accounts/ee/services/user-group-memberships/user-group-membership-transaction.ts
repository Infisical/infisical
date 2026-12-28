import { Actor } from "@app/domains/lib/actor-context";
import { EntityNotFoundError, PermissionDeniedError, RuleViolationError } from "@app/domains/lib/errors";
import { TTransaction, TTransactionRunner } from "@app/domains/lib/transactions";
import { TGroupMemberService, TGroupRef } from "@app/domains/platform/access-control/ce/module";
import { Meter, TUsageMeteringService } from "@app/domains/platform/license/ce/module";

import { User } from "../../../ce/models/user";
import { TUserGroupMembershipStores } from "../dependencies";

// The group a membership change names: its org-access locks are keyed on rootOrgId, and refusals name the slug.
export type TUserGroupRef = TGroupRef & { slug: string };

export type TUserGroupChange = {
  group: TUserGroupRef;
  userIds: string[];
  // Refuse users already in the group (add) or not in it (remove). Otherwise they are left out.
  strict: boolean;
};

export type TUserGroupMembershipChange = TUserGroupChange & { action: "add" | "remove" };

// User group adds and removes on the caller's transaction (SCIM, SAML, OIDC, LDAP and GitHub sync). No network.
// Cleanup after a removal and legacy keys after an add run on Access Control's events, after commit.
export type TUserGroupMembershipTransaction = {
  // Users who have not finished signing up join as pending members. Returns the users added.
  addUsers(input: TUserGroupChange): Promise<User[]>;
  // Pending members included. Returns the users removed.
  removeUsers(input: TUserGroupChange): Promise<User[]>;
};

const findUsers = async (stores: TUserGroupMembershipStores, userIds: string[]): Promise<User[]> => {
  const uniqueIds = [...new Set(userIds)];
  if (!uniqueIds.length) return [];
  const users = await stores.userStore.listByIds(uniqueIds);
  if (users.length < uniqueIds.length) throw new EntityNotFoundError({ message: "Members not found" });
  return users;
};

export class UserGroupMembershipTransaction implements TUserGroupMembershipTransaction {
  constructor(
    private readonly transactionRunner: TTransactionRunner<TUserGroupMembershipStores>,
    private readonly groupMemberService: TGroupMemberService,
    private readonly usageMeteringService: TUsageMeteringService
  ) {}

  addUsers({ group, userIds, strict }: TUserGroupChange): Promise<User[]> {
    return this.transactionRunner.run(async ({ stores, tx }) => {
      const users = await findUsers(stores, userIds);
      if (!users.length) return [];

      const added = await this.groupMemberService.within(tx).addMembers({
        group,
        members: users.map((user) => ({ actor: Actor.user(user.id), isPending: !user.isAccepted }))
      });
      // Checked on what the insert left out, in the transaction, so a concurrent add can't slip past it.
      if (strict && added.length < users.length) {
        throw new RuleViolationError({ message: `User(s) are already part of the group ${group.slug}` });
      }
      return this.changed(tx, group, users, added);
    });
  }

  removeUsers({ group, userIds, strict }: TUserGroupChange): Promise<User[]> {
    return this.transactionRunner.run(async ({ stores, tx }) => {
      const users = await findUsers(stores, userIds);
      if (!users.length) return [];

      const removed = await this.groupMemberService
        .within(tx)
        .removeMembers({ groupId: group.id, actors: users.map((user) => Actor.user(user.id)) });
      if (strict && removed.length < users.length) {
        throw new PermissionDeniedError({ message: `User(s) are not part of the group ${group.slug}` });
      }
      return this.changed(tx, group, users, removed);
    });
  }

  private changed(tx: TTransaction, group: TUserGroupRef, users: User[], members: { actor: { id: string } }[]): User[] {
    if (!members.length) return [];
    // Users may now be in, or have left, a secret-manager or PAM project through this group. The recount reads
    // committed rows, so queue it only once the change is in.
    tx.afterCommit(async () => {
      this.usageMeteringService.emit(group.orgId, Meter.SecretIdentities);
      this.usageMeteringService.emit(group.orgId, Meter.PamIdentities);
    });
    const changedIds = new Set(members.map(({ actor }) => actor.id));
    return users.filter((user) => changedIds.has(user.id));
  }
}
