import { TDbClient } from "@app/db";
import { poolStoreConnection, singleStoreConnection } from "@app/domains/lib/data-access";
import type { TDomainKeyStore } from "@app/domains/lib/key-store";
import { TransactionRunner } from "@app/domains/lib/transactions";
import { TEventEmitterService } from "@app/domains/platform/events/ce/module";

import { AccessControlInstanceCountStore } from "./data-access/access-control-instance-count-store";
import { PostgresAccessControlLocks } from "./data-access/access-control-locks";
import { ActorGrantsCache } from "./data-access/actor-grants-cache";
import { GrantStore } from "./data-access/grant-store";
import { GroupMemberStore } from "./data-access/group-member-store";
import { IdentityAttributeStore } from "./data-access/identity-attribute-store";
import { MembershipStore } from "./data-access/membership-store";
import { PrivilegeStore } from "./data-access/privilege-store";
import { RoleStore } from "./data-access/role-store";
import { ActorGrantsService, TActorGrantsService } from "./services/actor-grants/service";
import { TAccessControlStores } from "./services/dependencies";
import { GroupMemberService, TGroupMemberService } from "./services/group-members/service";
import { GroupService, TGroupService } from "./services/groups/service";
import { DeletedPrivilegeGrants, TPrivilegeGrantsDeletedHandler } from "./services/helpers/deleted-privilege-grants";
import {
  AccessControlInstanceCountService,
  TAccessControlInstanceCountService
} from "./services/instance-count/service";
import { MembershipService, TMembershipService } from "./services/memberships/service";
import { PrivilegeService, TPrivilegeService } from "./services/privileges/service";
import { RoleService, TRoleService } from "./services/roles/service";

export * from "./models/actor-grants";
export { Actor } from "@app/domains/lib/actor-context";
export type {
  TActorKind,
  TActorRecord,
  TGroupMemberKind,
  TPrincipalActor,
  TPrincipalActorKind,
  TPrivilegeHolderKind
} from "@app/domains/lib/actor-context";
export * from "./models/actor-permission";
export * from "./models/grant";
export * from "./models/group";
export * from "./models/group-member";
export * from "./models/membership";
export * from "./models/org-membership-state";
export * from "./models/permission";
export * from "./models/privilege";
export * from "./models/project-member-grants";
export * from "./models/role";
export * from "./models/role-assignment";
export * from "./models/rule-identity";
export * from "./models/rule-set";
export * from "./models/temporary-access";
export type { TActorGrantsService, TActorGrantsTransaction } from "./services/actor-grants/service";
export type { TActorAttribute, TActorMembership, TGrantScope, TReachableProjectsPage } from "./services/dependencies";
export { GroupMembershipOrderBy } from "./services/dependencies";
export type {
  TGroupMembershipFilter,
  TGroupMembershipRoleView,
  TGroupMembershipScope,
  TGroupMembershipView
} from "./services/dependencies";
export type { TIdentityMembershipDetail, TIdentityMembershipScopeQuery } from "./services/dependencies";
export type { TGroupService } from "./services/groups/service";
export type { TGroupMemberService } from "./services/group-members/service";
export type { TGroupMembersTransaction, TGroupMemberToAdd } from "./services/group-members/group-members-transaction";
export type { TActorPrivilegeScope, TPrivilegeApprovalStatus, TUserAccountState } from "./services/dependencies";
export type { TPrivilegeGrantsDeletedHandler } from "./services/helpers/deleted-privilege-grants";
export type { TPrivilegeCountCap, TPrivilegesTransaction, TPrivilegeService } from "./services/privileges/service";
export type {
  TAddMembersRequest,
  TChangeMembershipRequest,
  TMembershipPlanFlags,
  TMembershipService,
  TResolveMembershipRolesInput
} from "./services/memberships/service";
export type { TMembershipsTransaction } from "./services/memberships/memberships-transaction";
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
export type {
  TAdminCountScope,
  TDueInvitation,
  TOrgActors,
  TOrgRoleAssignee,
  TPrincipalIds,
  TPrincipalReach,
  TPrincipalScope,
  TReachingOrgMembership,
  TRoleHolderRule,
  TUserIdPage,
  TUserOrgMembership
} from "./services/dependencies";
export type {
  TCreateGroupInput,
  TGroupManagementService,
  TGroupManagementTransaction,
  TGroupRoleInput,
  TOrgGroup,
  TOrgGroupRole,
  TOrgGroupRoleEntry,
  TOwnGroupsQuery
} from "./services/dependencies";
export * from "./services/helpers/membership-events";
export type {
  TCreateRoleInput,
  TResolvedRole,
  TResolveRolesInput,
  TRoleService,
  TUpdateRoleInput
} from "./services/roles/service";

export type {
  TAccessControlInstanceCounts,
  TAccessControlInstanceCountService
} from "./services/instance-count/service";

export type TAccessControlDeps = {
  db: TDbClient;
  keyStore: TDomainKeyStore;
  eventEmitterService: TEventEmitterService;
  // Seconds to serve cached grants without checking the fingerprint. 0 checks every read (tests).
  cacheMarkerTtlSeconds?: number;
};

// Base domain: depends only on Events, doesn't know what roles mean (scope owners do), does no permission checks.
export class AccessControlModule {
  readonly actorGrantsService: TActorGrantsService;

  readonly roleService: TRoleService;

  readonly groupService: TGroupService;

  readonly groupMemberService: TGroupMemberService;

  readonly membershipService: TMembershipService;

  readonly privilegeService: TPrivilegeService;

  private readonly deletedPrivilegeGrants = new DeletedPrivilegeGrants();
  readonly accessControlInstanceCountService: TAccessControlInstanceCountService;

  constructor({ db, keyStore, eventEmitterService, cacheMarkerTtlSeconds }: TAccessControlDeps) {
    const connection = poolStoreConnection(db);
    this.accessControlInstanceCountService = new AccessControlInstanceCountService(
      new AccessControlInstanceCountStore(connection)
    );
    const grantStore = new GrantStore(connection);
    const membershipStore = new MembershipStore(connection);
    const transactionRunner = new TransactionRunner<TAccessControlStores>(db, (trx, locks) => {
      const single = singleStoreConnection(trx);
      return {
        membershipStore: new MembershipStore(single),
        privilegeStore: new PrivilegeStore(single),
        groupMemberStore: new GroupMemberStore(single),
        identityAttributeStore: new IdentityAttributeStore(single),
        grantStore: new GrantStore(single),
        roleStore: new RoleStore(single),
        accessControlLocks: new PostgresAccessControlLocks(trx),
        locks
      };
    });
    this.actorGrantsService = new ActorGrantsService(
      grantStore,
      new ActorGrantsCache(keyStore, cacheMarkerTtlSeconds),
      transactionRunner
    );
    this.roleService = new RoleService(grantStore, new RoleStore(connection));
    this.groupService = new GroupService(grantStore, membershipStore);
    this.groupMemberService = new GroupMemberService(
      new GroupMemberStore(connection),
      transactionRunner,
      eventEmitterService
    );
    this.privilegeService = new PrivilegeService(
      new PrivilegeStore(connection),
      transactionRunner,
      this.deletedPrivilegeGrants
    );
    this.membershipService = new MembershipService(
      membershipStore,
      grantStore,
      transactionRunner,
      eventEmitterService,
      new IdentityAttributeStore(connection),
      this.deletedPrivilegeGrants
    );
  }

  // Register before serving requests: deleting a privilege that came from a grant throws until a handler exists.
  onPrivilegeGrantsDeleted(handler: TPrivilegeGrantsDeletedHandler): void {
    this.deletedPrivilegeGrants.register(handler);
  }
}
