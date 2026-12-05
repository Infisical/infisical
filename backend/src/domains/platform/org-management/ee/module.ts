import type { TActorContextBase } from "@app/domains/lib/actor-context";
import { TGroupManagementService, TMembershipService } from "@app/domains/platform/access-control/ce/module";
import { TLicenseService } from "@app/domains/platform/license/ce/module";
import {
  TActorContextService,
  TOrganizationsService,
  TOrgPermissionService
} from "@app/domains/platform/organizations/ce/module";

import { OrgGroupService, TOrgGroupService } from "./services/org-groups/service";
import { SubOrgService, TSubOrgService } from "./services/sub-orgs/service";

export type { TOrgGroupService, TOrgGroupView } from "./services/org-groups/service";
export { SubOrgOrderBy } from "./services/sub-orgs/service";
export type { TSubOrgService, TSubOrgTransaction } from "./services/sub-orgs/service";
export type { TSubOrganizationRecord } from "./models/sub-organization";
export { registerOrgGroupRouter } from "./router/group-router";
export { registerOrgRoleRouter } from "./router/org-role-router";
export { registerSubOrgRouter } from "./router/sub-org-router";

export type TOrgManagementEeDeps = {
  orgPermissionService: TOrgPermissionService;
  licenseService: TLicenseService;
  groupManagementService: TGroupManagementService;
  actorContextService: TActorContextService<TActorContextBase>;
  membershipService: TMembershipService;
  organizationsService: TOrganizationsService;
};

export class OrgManagementEeModule {
  readonly orgGroupService: TOrgGroupService;

  readonly subOrgService: TSubOrgService;

  constructor({
    orgPermissionService,
    licenseService,
    groupManagementService,
    actorContextService,
    membershipService,
    organizationsService
  }: TOrgManagementEeDeps) {
    this.orgGroupService = new OrgGroupService(orgPermissionService, licenseService, groupManagementService);
    this.subOrgService = new SubOrgService(
      orgPermissionService,
      actorContextService,
      licenseService,
      membershipService,
      organizationsService
    );
  }
}
