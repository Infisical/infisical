import { TOrgMembershipService } from "../services/org-membership/service";
import { TOrganizationsAuditLog } from "./audit";

// What the routes need, handed in where the router is mounted. Routes never read from server.services.
export type TOrganizationsRouterDeps = {
  orgMembershipService: TOrgMembershipService;
  auditLog: TOrganizationsAuditLog;
};
