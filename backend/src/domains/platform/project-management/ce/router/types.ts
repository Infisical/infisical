import type { TAuditLogRecorderService } from "@app/domains/platform/audit-log-core/ce/module";

import { TProjectAccessNotifier } from "../services/dependencies";
import { TIdentityProjectMembershipService } from "../services/identity-project-memberships/service";
import { TProjectMembershipService } from "../services/project-membership/service";
import { TProjectManagementService } from "../services/projects/service";

// Routes get these at mount, never from server.services.
export type TProjectsRouterDeps = {
  projectMembershipService: TProjectMembershipService;
  projectManagementService: TProjectManagementService;
  projectAccessNotifier: TProjectAccessNotifier;
  auditLogRecorderService: TAuditLogRecorderService;
};

export type TProjectIdentityMembershipRouterDeps = {
  identityProjectMembershipService: TIdentityProjectMembershipService;
  auditLogRecorderService: TAuditLogRecorderService;
};
