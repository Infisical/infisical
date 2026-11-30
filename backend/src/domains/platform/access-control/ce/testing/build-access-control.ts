import { InMemoryKeyStore } from "@app/domains/lib/key-store/testing/in-memory-key-store";
import { InMemoryTransactionRunner } from "@app/domains/lib/transactions/testing/in-memory-transaction-runner";
import { FakeEventEmitterService } from "@app/domains/platform/events/ce/testing/fake-event-emitter-service";

import { ActorGrantsCache } from "../data-access/actor-grants-cache";
import { ActorGrantsService } from "../services/actor-grants/service";
import { TAccessControlStores } from "../services/dependencies";
import { GroupService } from "../services/groups/service";
import { MembershipService } from "../services/memberships/service";
import { PrivilegeService } from "../services/privileges/service";
import { RoleService } from "../services/roles/service";
import { InMemoryAccessControlLocks } from "./in-memory-access-control-locks";
import { InMemoryGrantSeeder } from "./in-memory-grant-seeder";
import { inMemoryGrantTransactions, InMemoryGrantStore, TInMemoryGrantRows } from "./in-memory-grant-store";
import { InMemoryGroupMemberWriteStore } from "./in-memory-group-member-write-store";
import { InMemoryGroupMembershipReadStore } from "./in-memory-group-membership-read-store";
import { InMemoryIdentityAttributeWriteStore } from "./in-memory-identity-attribute-write-store";
import { InMemoryMembershipQueryStore } from "./in-memory-membership-query-store";
import { InMemoryMembershipStore } from "./in-memory-membership-store";
import { InMemoryPrivilegeStore } from "./in-memory-privilege-store";
import { InMemoryPrivilegeWriteStore } from "./in-memory-privilege-write-store";
import { InMemoryRoleStore } from "./in-memory-role-store";

const copyRows = (rows: TInMemoryGrantRows): TInMemoryGrantRows =>
  Object.fromEntries(
    Object.entries(rows).map(([key, map]) => [
      key,
      new Map([...(map as Map<string, unknown>).entries()].map(([id, row]) => [id, structuredClone(row)]))
    ])
  ) as TInMemoryGrantRows;

// Cache checks the fingerprint on every read, so whatever `seed` writes shows up on the next call. Writes through
// membershipService land in the same rows, and a failed run restores them.
export const buildAccessControl = () => {
  const grantStore = new InMemoryGrantStore();
  const eventEmitterService = new FakeEventEmitterService();
  const privilegeWriteStore = new InMemoryPrivilegeWriteStore(grantStore);
  const privilegeStore = new InMemoryPrivilegeStore(grantStore);
  const lockLog: InMemoryAccessControlLocks[] = [];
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
        membershipStore: new InMemoryMembershipStore(grantStore),
        membershipQueryStore: new InMemoryMembershipQueryStore(grantStore),
        privilegeWriteStore,
        groupMemberWriteStore: new InMemoryGroupMemberWriteStore(grantStore),
        identityAttributeWriteStore: new InMemoryIdentityAttributeWriteStore(grantStore),
        grantStore,
        roleStore: new InMemoryRoleStore(grantStore),
        accessControlLocks,
        locks
      };
    }
  );
  return {
    grantStore,
    actorGrantsService: new ActorGrantsService(
      grantStore,
      new ActorGrantsCache(new InMemoryKeyStore(), 0),
      inMemoryGrantTransactions(grantStore)
    ),
    roleService: new RoleService(grantStore, new InMemoryRoleStore(grantStore)),
    groupService: new GroupService(grantStore, new InMemoryGroupMembershipReadStore(grantStore)),
    membershipService: new MembershipService(
      new InMemoryMembershipStore(grantStore),
      grantStore,
      transactionRunner,
      eventEmitterService,
      new InMemoryMembershipQueryStore(grantStore)
    ),
    privilegeService: new PrivilegeService(
      privilegeStore,
      new InMemoryTransactionRunner({ snapshot: () => null, restore: () => {} }, (locks) => ({ privilegeStore, locks }))
    ),
    eventEmitterService,
    privilegeWriteStore,
    privilegeStore,
    // For tests that open the transaction a within(tx) call joins.
    transactionRunner,
    // Locks each run took, newest last.
    takenLocks: () => lockLog.flatMap((locks) => locks.taken),
    seed: new InMemoryGrantSeeder(grantStore)
  };
};
