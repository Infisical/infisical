import { TDbClient } from "@app/db";
import { poolStoreConnection, singleStoreConnection } from "@app/domains/lib/data-access";
import { TransactionRunner } from "@app/domains/lib/transactions";
import { TMembershipService } from "@app/domains/platform/access-control/ce/module";
import { TLicenseService } from "@app/domains/platform/license/ce/module";
import { TOrganizationsService, TOrgPermissionService } from "@app/domains/platform/organizations/ce/module";

import { DnsClient } from "./clients/dns/client";
import { PostgresEmailDomainLocks } from "./data-access/email-domain-locks";
import { EmailDomainStore } from "./data-access/email-domain-store";
import { TEmailDomainStores } from "./services/dependencies";
import { EmailDomainService, TEmailDomainService } from "./services/email-domains/service";

export { EmailDomainStatus, EmailDomainVerificationError } from "./models/email-domain";
export type { TEmailDomainPage, TEmailDomainPageQuery } from "./services/dependencies";
export type { TEmailDomainService, TEmailDomainView } from "./services/email-domains/service";
export { registerEmailDomainRouter } from "./router/email-domain-router";

export type TOrganizationsEeDeps = {
  db: TDbClient;
  orgPermissionService: TOrgPermissionService;
  organizationsService: TOrganizationsService;
  licenseService: TLicenseService;
  membershipService: TMembershipService;
  config: { isCloud: boolean };
};

export class OrganizationsEeModule {
  readonly emailDomainService: TEmailDomainService;

  constructor({
    db,
    orgPermissionService,
    organizationsService,
    licenseService,
    membershipService,
    config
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
      new DnsClient(),
      membershipService,
      organizationsService,
      config.isCloud
    );
  }
}
