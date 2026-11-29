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
import { TEventEmitterService } from "@app/domains/platform/events/ce/module";
import { TLicenseService } from "@app/domains/platform/license/ce/module";

import { ActorOrgCache } from "./data-access/actor-org-cache";
import { BillableActorStore } from "./data-access/billable-actor-store";
import { ExternalGroupRoleMappingStore } from "./data-access/external-group-role-mapping-store";
import { IncidentContactStore } from "./data-access/incident-contact-store";
import { PostgresOrganizationLocks } from "./data-access/organization-locks";
import { OrganizationStore } from "./data-access/organization-store";
import { ActorContextService, TActorContextService } from "./services/actor-context/service";
import { TOrganizationsStores } from "./services/dependencies";
import { seatUsageCounters } from "./services/helpers/seat-usage-counters";
import { IncidentContactsService, TIncidentContactsService } from "./services/incident-contacts/service";
import { OrgDetailsService, TOrgDetailsService } from "./services/org-details/service";
import { OrgMembershipService, TOrgMembershipService } from "./services/org-membership/service";
import { OrgPermissionService, TOrgPermissionService } from "./services/org-permission/service";
import { OrgRoleService, TOrgRoleService } from "./services/org-roles/service";
import { OrganizationsService, TOrganizationsService } from "./services/organizations/service";
import { SsoSessionService, TSsoSessionService } from "./services/sso-session/service";

export * from "./models/incident-contact";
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
  TCreateOrgRoleInput,
  TOrgPermissionsView,
  TOrgRoleRule,
  TOrgRoleService,
  TOrgRoleView,
  TUpdateOrgRoleInput
} from "./services/org-roles/service";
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
  TOrganizationPage,
  TOrganizationRow,
  TOrganizationWithSubOrgs,
  TUserOrganization
} from "./services/dependencies";
export type { TIncidentContactsService } from "./services/incident-contacts/service";
export type { TOrganizationDetails, TOrgDetailsService } from "./services/org-details/service";
export { OrganizationModifiedEventV1 } from "./services/helpers/organization-events";
export type { TOrganizationModifiedEventData } from "./services/helpers/organization-events";
export { OrgWithSubOrgsSchema, sanitizedOrganizationSchema } from "./router/organization-schemas";
export { OrganizationsAuditEvent } from "./router/audit";
export type { TOrganizationsAuditEntry, TOrganizationsAuditLog } from "./router/audit";
export { registerOrgGroupMembershipRouter } from "./router/org-group-membership-router";
export {
  registerOrganizationRouter,
  registerOrganizationV2Router,
  registerUserOrganizationsRouter
} from "./router/organization-router";
export type { TOrganizationRouterDeps } from "./router/organization-router";
export type { TOrganizationsRouterDeps } from "./router/types";
export type {
  TCreateOrganizationInput,
  TOrganizationsTransaction
} from "./services/organizations/organizations-transaction";
export type { TOrganizationsService } from "./services/organizations/service";
export { seatUsageCounters } from "./services/helpers/seat-usage-counters";

export type TOrganizationsDeps = {
  db: TDbClient;
  actorGrantsService: TActorGrantsService;
  roleService: TRoleService;
  groupService: TGroupService;
  membershipService: TMembershipService;
  licenseService: TLicenseService;
  eventEmitterService: TEventEmitterService;
  // JWT_REFRESH_LIFETIME: the session lifetime of an org without its own.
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

  readonly orgMembershipService: TOrgMembershipService;

  readonly incidentContactsService: TIncidentContactsService;

  readonly orgDetailsService: TOrgDetailsService;
  readonly orgRoleService: TOrgRoleService;

  // The seat meters, registered with License from domains.ts.
  readonly usageCounters: ReturnType<typeof seatUsageCounters>;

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
    this.organizationsService = new OrganizationsService(
      organizationStore,
      new BillableActorStore(connection),
      new TransactionRunner<TOrganizationsStores>(db, (trx, locks) => ({
        organizationStore: new OrganizationStore(singleStoreConnection(trx)),
        billableActorStore: new BillableActorStore(singleStoreConnection(trx)),
        organizationLocks: new PostgresOrganizationLocks(trx),
        locks
      })),
      membershipService,
      eventEmitterService
    );
    this.incidentContactsService = new IncidentContactsService(
      this.orgPermissionService,
      new IncidentContactStore(connection)
    );
    this.orgDetailsService = new OrgDetailsService(
      this.orgPermissionService,
      organizationStore,
      defaultUserTokenExpiration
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
    this.orgRoleService = new OrgRoleService(
      this.orgPermissionService,
      licenseService,
      roleService,
      new ExternalGroupRoleMappingStore(connection)
    );
  }
}
