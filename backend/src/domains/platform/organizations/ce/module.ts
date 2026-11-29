import { TDbClient } from "@app/db";
import { ActorContextMemo, type TActorContextBase } from "@app/domains/lib/actor-context";
import { poolStoreConnection, singleStoreConnection } from "@app/domains/lib/data-access";
import { TransactionRunner } from "@app/domains/lib/transactions";
import {
  TActorGrantsService,
  TGroupService,
  TMembershipService,
  TRoleService
} from "@app/domains/platform/access-control/ce/module";
import { TLicenseService } from "@app/domains/platform/license/ce/module";

import { ActorOrgCache } from "./data-access/actor-org-cache";
import { BillableActorStore } from "./data-access/billable-actor-store";
import { OrganizationStore } from "./data-access/organization-store";
import { ActorContextService, TActorContextService } from "./services/actor-context/service";
import { TOrganizationsStores } from "./services/dependencies";
import { seatUsageCounters } from "./services/helpers/seat-usage-counters";
import { OrgMembershipService, TOrgMembershipService } from "./services/org-membership/service";
import { OrgPermissionService, TOrgPermissionService } from "./services/org-permission/service";
import { OrganizationsService, TOrganizationsService } from "./services/organizations/service";
import { SsoSessionService, TSsoSessionService } from "./services/sso-session/service";

export * from "./models/organization";
export * from "./models/org-permission";
export * from "./models/permissions/org-permission-set";
export * from "./models/org-member-rules";
export * from "./models/org-roles";
export * from "./models/sso-policy";
export type { TActorContextService, TRequestActorContext } from "./services/actor-context/service";
export type {
  TGetOrgPermissionInput,
  TOrgPermissionService,
  TOrgRolePermission
} from "./services/org-permission/service";
export type { TSsoSessionService } from "./services/sso-session/service";
export type {
  TAddOrgGroupInput,
  TGetOrgGroupInput,
  TListOrgGroupsInput,
  TOrgGroupMember,
  TOrgMemberAddition,
  TOrgMemberChange,
  TOrgMembershipService,
  TOrgMembershipTransaction,
  TUpdateOrgGroupInput
} from "./services/org-membership/service";
export type {
  TIdentityOwnership,
  TListRootOrganizationsQuery,
  TOrganization,
  TOrganizationName,
  TOrganizationPage
} from "./services/dependencies";
export { OrganizationsAuditEvent } from "./router/audit";
export type { TOrganizationsAuditEntry, TOrganizationsAuditLog } from "./router/audit";
export { registerOrgGroupMembershipRouter } from "./router/org-group-membership-router";
export type { TOrganizationsRouterDeps } from "./router/types";
export type { TOrganizationsTransaction } from "./services/organizations/organizations-transaction";
export type { TOrganizationsService } from "./services/organizations/service";
export { seatUsageCounters } from "./services/helpers/seat-usage-counters";

export type TOrganizationsDeps = {
  db: TDbClient;
  actorGrantsService: TActorGrantsService;
  roleService: TRoleService;
  groupService: TGroupService;
  membershipService: TMembershipService;
  licenseService: TLicenseService;
  // Tests pass 0 so an org change shows up on the next request.
  actorOrgCacheTtlSeconds?: number;
};

export class OrganizationsModule {
  readonly organizationsService: TOrganizationsService;

  readonly orgPermissionService: TOrgPermissionService;

  readonly ssoSessionService: TSsoSessionService;

  // Builds the principal and org only; the top level adds the audit configuration (server/lib/actor-context-builder.ts).
  readonly actorContextService: TActorContextService<TActorContextBase>;

  readonly orgMembershipService: TOrgMembershipService;

  // The seat meters, registered with License from domains.ts.
  readonly usageCounters: ReturnType<typeof seatUsageCounters>;

  constructor({
    db,
    actorGrantsService,
    roleService,
    groupService,
    membershipService,
    licenseService,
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
    this.organizationsService = new OrganizationsService(
      organizationStore,
      new BillableActorStore(connection),
      new TransactionRunner<TOrganizationsStores>(db, (trx, locks) => ({
        organizationStore: new OrganizationStore(singleStoreConnection(trx)),
        billableActorStore: new BillableActorStore(singleStoreConnection(trx)),
        locks
      }))
    );
    this.usageCounters = seatUsageCounters(this.organizationsService);
    this.orgMembershipService = new OrgMembershipService(
      this.orgPermissionService,
      this.actorContextService,
      licenseService,
      membershipService,
      groupService,
      roleService
    );
  }
}
