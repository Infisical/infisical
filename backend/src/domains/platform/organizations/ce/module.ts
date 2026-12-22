import { TDbClient } from "@app/db";
import { ActorContextMemo, type TActorContextBase } from "@app/domains/lib/actor-context";
import { poolStoreConnection, ReadFrom, singleStoreConnection } from "@app/domains/lib/data-access";
import { TransactionRunner } from "@app/domains/lib/transactions";
import {
  TActorGrantsService,
  TGroupService,
  TMembershipService,
  TRoleService
} from "@app/domains/platform/access-control/ce/module";
import { TEventEmitterService } from "@app/domains/platform/events/ce/module";
import { TLicenseService } from "@app/domains/platform/license/ce/module";

import { ActorOrgCache } from "./data-access/actor-org-cache";
import { BillableActorStore } from "./data-access/billable-actor-store";
import { PostgresOrganizationLocks } from "./data-access/organization-locks";
import { OrganizationStore } from "./data-access/organization-store";
import { SubOrgStore } from "./data-access/sub-org-store";
import { ActorContextService, TActorContextService } from "./services/actor-context/service";
import { TOrganizationsStores } from "./services/dependencies";
import { OrgGroupMembershipService, TOrgGroupMembershipService } from "./services/org-group-memberships/service";
import {
  OrgIdentityMembershipService,
  TOrgIdentityMembershipService
} from "./services/org-identity-memberships/service";
import { OrgPermissionService, TOrgPermissionService } from "./services/org-permission/service";
import { OrgUserMembershipService, TOrgUserMembershipService } from "./services/org-user-memberships/service";
import { OrganizationsService, TOrganizationsService } from "./services/organizations/service";
import { SsoSessionService, TSsoSessionService } from "./services/sso-session/service";

export * from "./models/org-level";
export * from "./models/organization";
export * from "./models/org-permission";
export * from "./models/permissions/org-permission-set";
export { InviteSeats } from "./models/invite-seats";
export * from "./models/org-roles";
export * from "./models/sso-policy";
export type { TActorContextService, TRequestActorContext } from "./services/actor-context/service";
export type {
  TGetOrgPermissionInput,
  TOrgPermissionService,
  TOrgRolePermission
} from "./services/org-permission/service";
export type { TSsoSessionService } from "./services/sso-session/service";
export type { TOrgGroupMembershipService } from "./services/org-group-memberships/service";
export type { TOrgIdentityMembershipService } from "./services/org-identity-memberships/service";
export type { TOrgUserMembershipService } from "./services/org-user-memberships/service";
export type {
  TIdentityOwnership,
  TListRootOrganizationsQuery,
  TOrganization,
  TOrganizationName,
  TOrganizationPage,
  TOrganizationView,
  TOrgTree,
  TSubOrganization,
  TSubOrgListQuery
} from "./services/dependencies";
export { OrganizationModifiedEventV1 } from "./services/helpers/organization-events";
export type { TOrganizationModifiedEventData } from "./services/helpers/organization-events";
export { sanitizedOrganizationSchema } from "./router/organization-schemas";
export type { TOrganizationsTransaction } from "./services/organizations/organizations-transaction";
export type { TOrganizationsService } from "./services/organizations/service";
export type { TOrganizationSettings, TOrgAiSettings, TOrgMfaSettings } from "./services/dependencies";

export type TOrganizationsDeps = {
  db: TDbClient;
  actorGrantsService: TActorGrantsService;
  roleService: TRoleService;
  groupService: TGroupService;
  membershipService: TMembershipService;
  licenseService: TLicenseService;
  eventEmitterService: TEventEmitterService;
  // JWT_REFRESH_LIFETIME. Used when the org sets no session lifetime.
  defaultUserTokenExpiration: string;
  // Tests pass 0 so an org change shows up on the next request.
  actorOrgCacheTtlSeconds?: number;
};

export class OrganizationsModule {
  readonly organizationsService: TOrganizationsService;

  readonly orgPermissionService: TOrgPermissionService;

  readonly ssoSessionService: TSsoSessionService;

  // Builds the principal and org only; the top level adds the audit configuration (server/lib/actor-context-builder.ts).
  readonly actorContextService: TActorContextService<TActorContextBase>;

  readonly orgUserMembershipService: TOrgUserMembershipService;

  readonly orgIdentityMembershipService: TOrgIdentityMembershipService;

  readonly orgGroupMembershipService: TOrgGroupMembershipService;

  // License exchanges its key at boot, before this module exists, so it gets this one read instead of the service.
  // Primary, so the org created at admin signup is seen at once.
  static instanceOrgReader(db: TDbClient): { findOldestRootOrgId(): Promise<string | null> } {
    const store = new OrganizationStore(poolStoreConnection(db));
    return { findOldestRootOrgId: () => store.findOldestRootOrgId({ readFrom: ReadFrom.Primary }) };
  }

  constructor({
    db,
    actorGrantsService,
    roleService,
    groupService,
    membershipService,
    licenseService,
    eventEmitterService,
    defaultUserTokenExpiration,
    actorOrgCacheTtlSeconds
  }: TOrganizationsDeps) {
    const connection = poolStoreConnection(db);
    const organizationStore = new OrganizationStore(connection);
    this.orgPermissionService = new OrgPermissionService(actorGrantsService, roleService, new ActorContextMemo());
    this.ssoSessionService = new SsoSessionService(this.orgPermissionService);
    this.actorContextService = new ActorContextService(
      organizationStore,
      this.ssoSessionService,
      new ActorOrgCache(actorOrgCacheTtlSeconds)
    );
    const transactionRunner = new TransactionRunner<TOrganizationsStores>(db, (trx, locks) => ({
      organizationStore: new OrganizationStore(singleStoreConnection(trx)),
      billableActorStore: new BillableActorStore(singleStoreConnection(trx)),
      organizationLocks: new PostgresOrganizationLocks(trx),
      locks
    }));
    this.organizationsService = new OrganizationsService(
      organizationStore,
      new BillableActorStore(connection),
      new SubOrgStore(connection),
      transactionRunner,
      membershipService,
      eventEmitterService,
      this.orgPermissionService,
      defaultUserTokenExpiration
    );
    this.orgUserMembershipService = new OrgUserMembershipService(
      this.orgPermissionService,
      licenseService,
      membershipService,
      roleService,
      organizationStore,
      transactionRunner
    );
    this.orgIdentityMembershipService = new OrgIdentityMembershipService(
      this.orgPermissionService,
      this.actorContextService,
      licenseService,
      membershipService
    );
    this.orgGroupMembershipService = new OrgGroupMembershipService(
      this.orgPermissionService,
      this.actorContextService,
      licenseService,
      membershipService,
      groupService
    );
  }
}
