import type { TAuditLogRecorderService } from "@app/domains/platform/audit-log/ce/module";

import { TProjectAccessNotifier } from "../services/dependencies";
import { TProjectLifecycleService } from "../services/project-lifecycle/service";
import { TProjectMembershipService } from "../services/project-membership/service";

// What the routes need, handed in where the router is mounted. Routes never read from server.services.
export type TProjectsRouterDeps = {
  projectMembershipService: TProjectMembershipService;
  projectLifecycleService: TProjectLifecycleService;
  projectAccessNotifier: TProjectAccessNotifier;
  auditLogRecorderService: TAuditLogRecorderService;
};
