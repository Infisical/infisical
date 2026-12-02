import type { TAuditLogRecorderService } from "@app/domains/platform/audit-log/ce/module";

import { TProjectAccessNotifier } from "../services/dependencies";
import { TProjectMembershipService } from "../services/project-membership/service";
import { TProjectManagementService } from "../services/projects/service";

// What the routes need, handed in where the router is mounted. Routes never read from server.services.
export type TProjectsRouterDeps = {
  projectMembershipService: TProjectMembershipService;
  projectManagementService: TProjectManagementService;
  projectAccessNotifier: TProjectAccessNotifier;
  auditLogRecorderService: TAuditLogRecorderService;
};
