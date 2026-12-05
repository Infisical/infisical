import { TDbClient } from "@app/db";
import { poolStoreConnection } from "@app/domains/lib/data-access";
import { TRoleService } from "@app/domains/platform/access-control/ce/module";
import { TLicenseService } from "@app/domains/platform/license/ce/module";
import { TOrgPermissionService } from "@app/domains/platform/organizations/ce/module";

import { IncidentContactStore } from "./data-access/incident-contact-store";
import { TExternalGroupRoleMappings } from "./services/dependencies";
import { IncidentContactsService, TIncidentContactsService } from "./services/incident-contacts/service";
import { OrgRoleService, TOrgRoleService } from "./services/org-roles/service";

export type { TIncidentContactsService } from "./services/incident-contacts/service";
export type { TOrgRoleService } from "./services/org-roles/service";
export { registerIncidentContactRouter } from "./router/incident-contact-router";
export { registerOrgGroupMembershipRouter } from "./router/org-group-membership-router";

export type TOrgManagementDeps = {
  db: TDbClient;
  orgPermissionService: TOrgPermissionService;
  licenseService: TLicenseService;
  roleService: TRoleService;
  externalGroupRoleMappings: TExternalGroupRoleMappings;
};

export class OrgManagementModule {
  readonly incidentContactsService: TIncidentContactsService;

  readonly orgRoleService: TOrgRoleService;

  constructor({
    db,
    orgPermissionService,
    licenseService,
    roleService,
    externalGroupRoleMappings
  }: TOrgManagementDeps) {
    const connection = poolStoreConnection(db);
    this.incidentContactsService = new IncidentContactsService(
      orgPermissionService,
      new IncidentContactStore(connection)
    );
    this.orgRoleService = new OrgRoleService(
      orgPermissionService,
      licenseService,
      roleService,
      externalGroupRoleMappings
    );
  }
}
