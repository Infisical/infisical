import { TTelemetryRecorder } from "@app/domains/lib/telemetry";
import type { TAuditLogRecorderService } from "@app/domains/platform/audit-log-core/ce/module";

import { TOrgRoleService } from "../../ce/services/org-roles/service";
import { TOrgGroupService } from "../services/org-groups/service";
import { TSubOrgService } from "../services/sub-orgs/service";
import { TUserGroupMemberService } from "../services/user-group-members/service";

// Passed in at mount. Routes never read from server.services.
type TOrgManagementEeRouterDeps = {
  auditLogRecorderService: TAuditLogRecorderService;
  telemetry: TTelemetryRecorder;
};

export type TOrgRoleRouterDeps = TOrgManagementEeRouterDeps & { orgRoleService: TOrgRoleService };

export type TGroupRouterDeps = TOrgManagementEeRouterDeps & { orgGroupService: TOrgGroupService };

export type TUserGroupMemberRouterDeps = TOrgManagementEeRouterDeps & {
  userGroupMemberService: TUserGroupMemberService;
};

export type TSubOrgRouterDeps = Pick<TOrgManagementEeRouterDeps, "auditLogRecorderService"> & {
  subOrgService: TSubOrgService;
};
