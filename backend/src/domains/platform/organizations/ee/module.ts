import { TDbClient } from "@app/db";
import type { TActorContextBase } from "@app/domains/lib/actor-context";
import { poolStoreConnection, singleStoreConnection } from "@app/domains/lib/data-access";
import { TransactionRunner } from "@app/domains/lib/transactions";
import { TGroupManagementService, TMembershipService } from "@app/domains/platform/access-control/ce/module";
import { TLicenseService } from "@app/domains/platform/license/ce/module";
import {
  TActorContextService,
  TOrganizationsService,
  TOrgPermissionService
} from "@app/domains/platform/organizations/ce/module";

import { DnsClient } from "./clients/dns/client";
import { PostgresEmailDomainLocks } from "./data-access/email-domain-locks";
import { EmailDomainStore } from "./data-access/email-domain-store";
import { SubOrgStore } from "./data-access/sub-org-store";
import { TEmailDomainStores } from "./services/dependencies";
import { EmailDomainService, TEmailDomainService } from "./services/email-domains/service";
import { OrgGroupService, TOrgGroupService } from "./services/org-groups/service";
import { SubOrgService, TSubOrgService } from "./services/sub-orgs/service";

export { EmailDomainStatus, EmailDomainVerificationError } from "./models/email-domain";
export type { TEmailDomainService, TEmailDomainView } from "./services/email-domains/service";
export type { TOrgGroupService, TOrgGroupView } from "./services/org-groups/service";
export { SubOrgOrderBy } from "./services/sub-orgs/service";
export type { TSubOrgService, TSubOrgTransaction } from "./services/sub-orgs/service";
export type { TNewSubOrganization, TSubOrganizationRecord } from "./models/sub-organization";
export { OrganizationsEeAuditEvent, OrganizationsEeTelemetryEvent } from "./router/audit";
export type { TOrganizationsEeAuditLog, TOrganizationsEeTelemetry } from "./router/audit";
export { registerEmailDomainRouter } from "./router/email-domain-router";
export { registerOrgGroupRouter } from "./router/group-router";
export { registerOrgRoleRouter } from "./router/org-role-router";
export { registerSubOrgRouter } from "./router/sub-org-router";

export type TOrganizationsEeDeps = {
  db: TDbClient;
  orgPermissionService: TOrgPermissionService;
  licenseService: TLicenseService;
  groupManagementService: TGroupManagementService;
  actorContextService: TActorContextService<TActorContextBase>;
  membershipService: TMembershipService;
  organizationsService: TOrganizationsService;
};

// Organizations' paid features: email domains for SSO, groups and sub-orgs.
export class OrganizationsEeModule {
  readonly emailDomainService: TEmailDomainService;

  readonly orgGroupService: TOrgGroupService;

  readonly subOrgService: TSubOrgService;

  constructor({
    db,
    orgPermissionService,
    licenseService,
    groupManagementService,
    actorContextService,
    membershipService,
    organizationsService
  }: TOrganizationsEeDeps) {
    this.emailDomainService = new EmailDomainService(
      orgPermissionService,
      licenseService,
      new EmailDomainStore(poolStoreConnection(db)),
      new TransactionRunner<TEmailDomainStores>(db, (trx, locks) => ({
        emailDomainStore: new EmailDomainStore(singleStoreConnection(trx)),
        emailDomainLocks: new PostgresEmailDomainLocks(trx),
        locks
      })),
      new DnsClient()
    );
    this.orgGroupService = new OrgGroupService(orgPermissionService, licenseService, groupManagementService);
    this.subOrgService = new SubOrgService(
      orgPermissionService,
      actorContextService,
      licenseService,
      membershipService,
      new SubOrgStore(poolStoreConnection(db)),
      organizationsService
    );
  }
}
