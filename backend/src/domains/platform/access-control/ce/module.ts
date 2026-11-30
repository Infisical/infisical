import { TDbClient } from "@app/db";
import { poolStoreConnection, singleStoreConnection } from "@app/domains/lib/data-access";
import type { TDomainKeyStore } from "@app/domains/lib/key-store";
import { TransactionRunner } from "@app/domains/lib/transactions";
import { TEventEmitterService } from "@app/domains/platform/events/ce/module";

import { PostgresAccessControlLocks } from "./data-access/access-control-locks";
import { ActorGrantsCache } from "./data-access/actor-grants-cache";
import { GrantStore } from "./data-access/grant-store";
import { GroupMemberWriteStore } from "./data-access/group-member-write-store";
import { GroupMembershipReadStore } from "./data-access/group-membership-read-store";
import { IdentityAttributeWriteStore } from "./data-access/identity-attribute-write-store";
import { MembershipQueryStore } from "./data-access/membership-query-store";
import { MembershipStore } from "./data-access/membership-store";
import { PrivilegeStore } from "./data-access/privilege-store";
import { PrivilegeWriteStore } from "./data-access/privilege-write-store";
import { RoleStore } from "./data-access/role-store";
import { ActorGrantsService, TActorGrantsService } from "./services/actor-grants/service";
import { TAccessControlStores, TPrivilegeStores } from "./services/dependencies";
import { GroupService, TGroupService } from "./services/groups/service";
import { MembershipService, TMembershipService } from "./services/memberships/service";
import { PrivilegeService, TPrivilegeService } from "./services/privileges/service";
import { RoleService, TRoleService } from "./services/roles/service";

export * from "./models/actor-grants";
export * from "./models/actor-ref";
export * from "./models/actor-permission";
export * from "./models/grant";
export * from "./models/membership";
export * from "./models/permission";
export * from "./models/privilege";
export * from "./models/project-member-grants";
export * from "./models/role";
export * from "./models/role-assignment";
export * from "./models/rule-identity";
export * from "./models/rule-set";
export * from "./models/temporary-access";
export type { TActorGrantsService, TActorGrantsTransaction } from "./services/actor-grants/service";
export type {
  TActorMembership,
  TGrantActor,
  TGrantScope,
  TGroup,
  TReachableProject,
  TRoleOwner
} from "./services/dependencies";
export { GroupMembershipOrderBy } from "./services/dependencies";
export type {
  TGroupMembershipFilter,
  TGroupMembershipRoleView,
  TGroupMembershipScope,
  TGroupMembershipView
} from "./services/dependencies";
export type { TGroupService } from "./services/groups/service";
export type { TActorPrivilegeScope, TPrivilegeApprovalStatus } from "./services/dependencies";
export type { TPrivilegeService } from "./services/privileges/service";
export type {
  TAddMembersRequest,
  TChangeMembershipRequest,
  TMembershipPlanFlags,
  TMembershipService,
  TResolveMembershipRolesInput
} from "./services/memberships/service";
export type { TMembershipsTransaction, TOrgAccessCheckInput } from "./services/memberships/memberships-transaction";
export type {
  TAddMembersInput,
  TAddMembersResult,
  TChangeMembershipInput,
  TChangeMembershipResult,
  TRemoveMembersInput,
  TRemoveMembersResult,
  TRetainRole,
  TRevokeProjectAccessInput
} from "./services/memberships/membership-writes";
export type { TAdminCountScope, TOrgActors } from "./services/dependencies";
export type { TGroupManagementService, TGroupRoleInput, TOrgGroup, TOrgGroupRole } from "./services/dependencies";
export * from "./services/helpers/membership-events";
export type {
  TCreateRoleInput,
  TResolvedRole,
  TResolveRolesInput,
  TRoleService,
  TUpdateRoleInput
} from "./services/roles/service";

export type TAccessControlDeps = {
  db: TDbClient;
  keyStore: TDomainKeyStore;
  eventEmitterService: TEventEmitterService;
  // Seconds to serve cached grants without checking the fingerprint. 0 checks every read (tests).
  cacheMarkerTtlSeconds?: number;
};

// Who holds what (memberships, roles, privileges, groups, attributes). Base domain: depends only on Events, doesn't
// know what roles mean (scope owners do) and does no permission checks.
export class AccessControlModule {
  readonly actorGrantsService: TActorGrantsService;

  readonly roleService: TRoleService;

  readonly groupService: TGroupService;

  readonly membershipService: TMembershipService;

  readonly privilegeService: TPrivilegeService;

  constructor({ db, keyStore, eventEmitterService, cacheMarkerTtlSeconds }: TAccessControlDeps) {
    const connection = poolStoreConnection(db);
    const grantStore = new GrantStore(connection);
    this.actorGrantsService = new ActorGrantsService(
      grantStore,
      new ActorGrantsCache(keyStore, cacheMarkerTtlSeconds),
      new TransactionRunner(db, (trx) => ({ grantStore: new GrantStore(singleStoreConnection(trx)) }))
    );
    this.roleService = new RoleService(grantStore, new RoleStore(connection));
    this.groupService = new GroupService(grantStore, new GroupMembershipReadStore(connection));
    this.privilegeService = new PrivilegeService(
      new PrivilegeStore(connection),
      new TransactionRunner<TPrivilegeStores>(db, (trx, locks) => ({
        privilegeStore: new PrivilegeStore(singleStoreConnection(trx)),
        locks
      }))
    );
    this.membershipService = new MembershipService(
      new MembershipStore(connection),
      grantStore,
      new TransactionRunner<TAccessControlStores>(db, (trx, locks) => {
        const single = singleStoreConnection(trx);
        return {
          membershipStore: new MembershipStore(single),
          membershipQueryStore: new MembershipQueryStore(single),
          privilegeWriteStore: new PrivilegeWriteStore(single),
          groupMemberWriteStore: new GroupMemberWriteStore(single),
          identityAttributeWriteStore: new IdentityAttributeWriteStore(single),
          grantStore: new GrantStore(single),
          roleStore: new RoleStore(single),
          accessControlLocks: new PostgresAccessControlLocks(trx),
          locks
        };
      }),
      eventEmitterService,
      new MembershipQueryStore(connection)
    );
  }
}
