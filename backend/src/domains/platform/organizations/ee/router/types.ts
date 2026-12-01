import type { TAuditLogRecorderService } from "@app/domains/platform/audit-log/ce/module";
import { TOrgRoleService } from "@app/domains/platform/organizations/ce/module";

import { TEmailDomainService } from "../services/email-domains/service";
import { TOrgGroupService } from "../services/org-groups/service";
import { TSubOrgService } from "../services/sub-orgs/service";
import { TOrganizationsEeTelemetry } from "./audit";

// What the EE routes need, handed in where the routers are mounted. Routes never read from server.services.
export type TOrganizationsEeRouterDeps = {
  auditLogRecorderService: TAuditLogRecorderService;
  telemetry: TOrganizationsEeTelemetry;
};

export type TEmailDomainRouterDeps = TOrganizationsEeRouterDeps & { emailDomainService: TEmailDomainService };

export type TOrgRoleRouterDeps = TOrganizationsEeRouterDeps & { orgRoleService: TOrgRoleService };

export type TGroupRouterDeps = TOrganizationsEeRouterDeps & { orgGroupService: TOrgGroupService };

export type TSubOrgRouterDeps = Pick<TOrganizationsEeRouterDeps, "auditLogRecorderService"> & {
  subOrgService: TSubOrgService;
};
