import type { TAuditLogRecorderService } from "@app/domains/platform/audit-log-core/ce/module";
import { TOrgGroupMembershipService } from "@app/domains/platform/organizations/ce/module";

import { TIdentityListingService } from "../services/identity-listings/service";
import { TIdentityOrgMembershipService } from "../services/identity-org-memberships/service";
import { TIncidentContactsService } from "../services/incident-contacts/service";

// Passed in at mount. Routes never read from server.services.
export type TOrgGroupMembershipRouterDeps = {
  orgGroupMembershipService: TOrgGroupMembershipService;
  auditLogRecorderService: TAuditLogRecorderService;
};

export type TIncidentContactRouterDeps = { incidentContactsService: TIncidentContactsService };

export type TIdentityOrgMembershipRouterDeps = {
  identityOrgMembershipService: TIdentityOrgMembershipService;
  auditLogRecorderService: TAuditLogRecorderService;
};

export type TIdentityListingRouterDeps = { identityListingService: TIdentityListingService };
