import { TTelemetryRecorder } from "@app/domains/lib/telemetry";
import type { TAuditLogRecorderService } from "@app/domains/platform/audit-log/ce/module";
import { TOrgRoleService } from "@app/domains/platform/organizations/ce/module";

import { TEmailDomainService } from "../services/email-domains/service";
import { TOrgGroupService } from "../services/org-groups/service";
import { TSubOrgService } from "../services/sub-orgs/service";

// What the EE routes need, handed in where the routers are mounted. Routes never read from server.services.
export type TOrganizationsEeRouterDeps = {
  auditLogRecorderService: TAuditLogRecorderService;
  telemetry: TTelemetryRecorder;
};

export type TEmailDomainRouterDeps = TOrganizationsEeRouterDeps & { emailDomainService: TEmailDomainService };

export type TOrgRoleRouterDeps = TOrganizationsEeRouterDeps & { orgRoleService: TOrgRoleService };

export type TGroupRouterDeps = TOrganizationsEeRouterDeps & { orgGroupService: TOrgGroupService };

export type TSubOrgRouterDeps = Pick<TOrganizationsEeRouterDeps, "auditLogRecorderService"> & {
  subOrgService: TSubOrgService;
};
