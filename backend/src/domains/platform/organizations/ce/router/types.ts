import type { TAuditLogRecorderService } from "@app/domains/platform/audit-log/ce/module";

import { TOrgMembershipService } from "../services/org-membership/service";

// What the routes need, handed in where the router is mounted. Routes never read from server.services.
export type TOrganizationsRouterDeps = {
  orgMembershipService: TOrgMembershipService;
  auditLogRecorderService: TAuditLogRecorderService;
};
