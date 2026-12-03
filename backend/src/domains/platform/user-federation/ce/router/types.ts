import type { TAuditLogRecorderService } from "@app/domains/platform/audit-log/ce/module";

import { TExternalGroupRoleMappingsService } from "../services/external-group-role-mappings/service";
import { TOrgSsoSettingsService } from "../services/org-sso-settings/service";

// What the routes need, handed in where the routers are mounted. Routes never read from server.services.
export type TOrgSsoSettingsRouterDeps = {
  orgSsoSettingsService: TOrgSsoSettingsService;
  auditLogRecorderService: TAuditLogRecorderService;
};

export type TExternalGroupRoleMappingRouterDeps = {
  externalGroupRoleMappingsService: TExternalGroupRoleMappingsService;
  auditLogRecorderService: TAuditLogRecorderService;
};
