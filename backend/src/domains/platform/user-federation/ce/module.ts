import { TDbClient } from "@app/db";
import { poolStoreConnection, singleStoreConnection } from "@app/domains/lib/data-access";
import { TransactionRunner } from "@app/domains/lib/transactions";
import { TRoleService } from "@app/domains/platform/access-control/ce/module";
import { TLicenseService } from "@app/domains/platform/license/ce/module";
import { TOrgPermissionService } from "@app/domains/platform/organizations/ce/module";

import { PostgresExternalGroupRoleMappingLocks } from "./data-access/external-group-role-mapping-locks";
import { ExternalGroupRoleMappingStore } from "./data-access/external-group-role-mapping-store";
import { OrgSsoSettingsStore } from "./data-access/org-sso-settings-store";
import { TUserFederationDependents, TUserFederationStores } from "./services/dependencies";
import {
  ExternalGroupRoleMappingsService,
  TExternalGroupRoleMappingsService
} from "./services/external-group-role-mappings/service";
import { UserFederationDependents } from "./services/helpers/user-federation-dependents";
import { OrgSsoSettingsService, TOrgSsoSettingsService } from "./services/org-sso-settings/service";

export * from "./models/external-group-role-mappings";
export * from "./models/org-sso-settings";
export { registerExternalGroupRoleMappingRouter } from "./router/external-group-role-mapping-router";
export { registerOrgSsoSettingsRouter } from "./router/org-sso-settings-router";
export type { TExternalGroupRoleMappingRouterDeps, TOrgSsoSettingsRouterDeps } from "./router/types";
export type { TSsoMethodDirectory, TUserFederationDependents } from "./services/dependencies";
export type {
  TExternalGroupRoleMappingRequest,
  TExternalGroupRoleMappingsService
} from "./services/external-group-role-mappings/service";
export type {
  TOrgSsoSettingsService,
  TOrgSsoSettingsTransaction,
  TOrgSsoSettingsView,
  TSignInSettingsChange
} from "./services/org-sso-settings/service";

export type TUserFederationDeps = {
  db: TDbClient;
  orgPermissionService: TOrgPermissionService;
  licenseService: TLicenseService;
  roleService: TRoleService;
};

export class UserFederationModule {
  readonly orgSsoSettingsService: TOrgSsoSettingsService;

  readonly externalGroupRoleMappingsService: TExternalGroupRoleMappingsService;

  private readonly dependents = new UserFederationDependents();

  constructor({ db, orgPermissionService, licenseService, roleService }: TUserFederationDeps) {
    const connection = poolStoreConnection(db);
    const transactionRunner = new TransactionRunner<TUserFederationStores>(db, (trx, locks) => ({
      orgSsoSettingsStore: new OrgSsoSettingsStore(singleStoreConnection(trx)),
      externalGroupRoleMappingStore: new ExternalGroupRoleMappingStore(singleStoreConnection(trx)),
      externalGroupRoleMappingLocks: new PostgresExternalGroupRoleMappingLocks(trx),
      locks
    }));
    this.orgSsoSettingsService = new OrgSsoSettingsService(
      new OrgSsoSettingsStore(connection),
      transactionRunner,
      orgPermissionService,
      licenseService,
      this.dependents.ssoMethodDirectory
    );
    this.externalGroupRoleMappingsService = new ExternalGroupRoleMappingsService(
      new ExternalGroupRoleMappingStore(connection),
      transactionRunner,
      orgPermissionService,
      licenseService,
      roleService
    );
  }

  // The EE module, built after this one, implements what is read from the SSO config tables; createDomains hands it
  // over once.
  register(dependents: TUserFederationDependents): void {
    this.dependents.register(dependents);
  }

  start(): void {
    if (!this.dependents.isRegistered()) {
      throw new Error(
        "User Federation's dependents were never registered. Call userFederation.register in createDomains before userFederation.start."
      );
    }
  }
}
