import { InMemoryKeyStore } from "@app/domains/lib/key-store/testing/in-memory-key-store";
import { InMemoryTransactionRunner } from "@app/domains/lib/transactions/testing/in-memory-transaction-runner";
import { FakeEventEmitterService } from "@app/domains/platform/events/ce/testing/fake-event-emitter-service";

import { ActorGrantsCache } from "../data-access/actor-grants-cache";
import { ActorGrantsService } from "../services/actor-grants/service";
import { TAccessControlStores } from "../services/dependencies";
import { GroupMemberService } from "../services/group-members/service";
import { GroupService } from "../services/groups/service";
import { DeletedPrivilegeGrants } from "../services/helpers/deleted-privilege-grants";
import { MembershipService } from "../services/memberships/service";
import { PrivilegeService } from "../services/privileges/service";
import { RoleService } from "../services/roles/service";
import { InMemoryAccessControlLocks } from "./in-memory-access-control-locks";
import { InMemoryGrantSeeder } from "./in-memory-grant-seeder";
import { inMemoryGrantTransactions, InMemoryGrantStore, TInMemoryGrantRows } from "./in-memory-grant-store";
import { InMemoryGroupMemberStore } from "./in-memory-group-member-store";
import { InMemoryIdentityAttributeStore } from "./in-memory-identity-attribute-store";
import { InMemoryMembershipStore } from "./in-memory-membership-store";
import { InMemoryPrivilegeStore } from "./in-memory-privilege-store";
import { InMemoryRoleStore } from "./in-memory-role-store";

const copyRows = (rows: TInMemoryGrantRows): TInMemoryGrantRows =>
  Object.fromEntries(
    Object.entries(rows).map(([key, map]) => [
      key,
      new Map([...(map as Map<string, unknown>).entries()].map(([id, row]) => [id, structuredClone(row)]))
    ])
  ) as TInMemoryGrantRows;

// The cache checks the fingerprint on every read, so `seed` writes show up on the next call. A failed run rolls its
// writes back.
export const buildAccessControl = () => {
  const grantStore = new InMemoryGrantStore();
  const eventEmitterService = new FakeEventEmitterService();
  const membershipStore = new InMemoryMembershipStore(grantStore);
  const privilegeStore = new InMemoryPrivilegeStore(grantStore);
  const lockLog: InMemoryAccessControlLocks[] = [];
  // Stands in for Approvals: records the grant ids each deleting transaction reported.
  const closedPrivilegeGrants: string[][] = [];
  const deletedPrivilegeGrants = new DeletedPrivilegeGrants();
  deletedPrivilegeGrants.register(async (_tx, grantIds) => {
    closedPrivilegeGrants.push(grantIds);
  });
  const transactionRunner = new InMemoryTransactionRunner<TAccessControlStores>(
    {
      snapshot: () => copyRows(grantStore.rows),
      restore: (snapshot) => {
        Object.entries(snapshot as TInMemoryGrantRows).forEach(([key, map]) => {
          const target = grantStore.rows[key as keyof TInMemoryGrantRows] as Map<string, unknown>;
          target.clear();
          (map as Map<string, unknown>).forEach((row, id) => target.set(id, row));
        });
      }
    },
    (locks) => {
      const accessControlLocks = new InMemoryAccessControlLocks(locks);
      lockLog.push(accessControlLocks);
      return {
        membershipStore,
        privilegeStore,
        groupMemberStore: new InMemoryGroupMemberStore(grantStore),
        identityAttributeStore: new InMemoryIdentityAttributeStore(grantStore),
        grantStore,
        roleStore: new InMemoryRoleStore(grantStore),
        accessControlLocks,
        locks
      };
    }
  );
  const roleStore = new InMemoryRoleStore(grantStore);
  return {
    membershipStore,
    grantStore,
    actorGrantsService: new ActorGrantsService(
      grantStore,
      new ActorGrantsCache(new InMemoryKeyStore(), 0),
      inMemoryGrantTransactions(grantStore)
    ),
    roleStore,
    roleService: new RoleService(grantStore, roleStore),
    groupService: new GroupService(grantStore, membershipStore),
    groupMemberService: new GroupMemberService(
      new InMemoryGroupMemberStore(grantStore),
      transactionRunner,
      eventEmitterService
    ),
    membershipService: new MembershipService(
      membershipStore,
      grantStore,
      transactionRunner,
      eventEmitterService,
      new InMemoryIdentityAttributeStore(grantStore),
      deletedPrivilegeGrants
    ),
    privilegeService: new PrivilegeService(privilegeStore, transactionRunner, deletedPrivilegeGrants),
    closedPrivilegeGrants,
    eventEmitterService,
    privilegeStore,
    // For tests that open the transaction a within(tx) call joins.
    transactionRunner,
    // Locks each run took, newest last.
    takenLocks: () => lockLog.flatMap((locks) => locks.taken),
    seed: new InMemoryGrantSeeder(grantStore)
  };
};
