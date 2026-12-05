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
import { PostgresOrganizationLocks } from "./data-access/organization-locks";
import { OrganizationStore } from "./data-access/organization-store";
import { SubOrgStore } from "./data-access/sub-org-store";
import { ActorContextService, TActorContextService } from "./services/actor-context/service";
import { TOrganizationsDependents, TOrganizationsStores } from "./services/dependencies";
import { OrganizationsDependents } from "./services/helpers/organizations-dependents";
import { OrgMembershipService, TOrgMembershipService } from "./services/org-membership/service";
import { OrgPermissionService, TOrgPermissionService } from "./services/org-permission/service";
import { OrganizationsService, TOrganizationsService } from "./services/organizations/service";
import { SsoSessionService, TSsoSessionService } from "./services/sso-session/service";

export * from "./models/org-level";
export * from "./models/organization";
export * from "./models/org-permission";
export * from "./models/permissions/org-permission-set";
export * from "./models/org-roles";
export * from "./models/sso-policy";
export type { TActorContextService, TRequestActorContext } from "./services/actor-context/service";
export type {
  TGetOrgPermissionInput,
  TOrgPermissionService,
  TOrgRolePermission
} from "./services/org-permission/service";
export type { TSsoSessionService } from "./services/sso-session/service";
export type { TOrgMembershipService } from "./services/org-membership/service";
export type {
  TIdentityOwnership,
  TListRootOrganizationsQuery,
  TOrganization,
  TOrganizationAgeAndMembers,
  TOrganizationName,
  TOrganizationPage,
  TOrganizationRow,
  TOrganizationWithAuthMethod,
  TOrgAuthMethodDirectory,
  TOrgIdAndName,
  TSubOrganization,
  TSubOrgListQuery
} from "./services/dependencies";
export { OrganizationModifiedEventV1 } from "./services/helpers/organization-events";
export type { TOrganizationModifiedEventData } from "./services/helpers/organization-events";
export { sanitizedOrganizationSchema } from "./router/organization-schemas";
export {
  registerOrganizationRouter,
  registerOrganizationV2Router,
  registerUserOrganizationsRouter
} from "./router/organization-router";
export type { TOrganizationsTransaction } from "./services/organizations/organizations-transaction";
export type { TOrganizationsService } from "./services/organizations/service";
export type { TOrganizationSettings, TOrgMfaSettings } from "./services/dependencies";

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

  readonly orgMembershipService: TOrgMembershipService;

  private readonly dependents = new OrganizationsDependents();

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
      defaultUserTokenExpiration,
      this.dependents.orgAuthMethodDirectory
    );
    this.orgMembershipService = new OrgMembershipService(
      this.orgPermissionService,
      this.actorContextService,
      licenseService,
      membershipService,
      groupService,
      roleService,
      transactionRunner
    );
  }

  // User Federation is built after this domain, so createDomains hands its directory in here, once. start() refuses to
  // run without it.
  register(dependents: TOrganizationsDependents): void {
    this.dependents.register(dependents);
  }

  start(): void {
    this.dependents.assertRegistered();
  }
}
