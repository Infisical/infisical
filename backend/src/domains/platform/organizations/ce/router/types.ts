import type { TAuditLogRecorderService } from "@app/domains/platform/audit-log/ce/module";

import { TOrgMembershipService } from "../services/org-membership/service";

// Passed in at mount. Routes never read from server.services.
export type TOrganizationsRouterDeps = {
  orgMembershipService: TOrgMembershipService;
  auditLogRecorderService: TAuditLogRecorderService;
};
