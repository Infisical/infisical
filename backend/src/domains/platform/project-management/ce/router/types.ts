import { TProjectAccessNotifier } from "../services/dependencies";
import { TProjectLifecycleService } from "../services/project-lifecycle/service";
import { TProjectMembershipService } from "../services/project-membership/service";
import { TProjectsAuditLog } from "./audit";

// What the routes need, handed in where the router is mounted. Routes never read from server.services.
export type TProjectsRouterDeps = {
  projectMembershipService: TProjectMembershipService;
  projectLifecycleService: TProjectLifecycleService;
  projectAccessNotifier: TProjectAccessNotifier;
  auditLog: TProjectsAuditLog;
};
