import { ProjectMembershipRole, ProjectType } from "@app/db/schemas";
import { StandardProjectRoles } from "@app/domains/platform/projects/ce/module";

import {
  iacProjectAdminPermissions,
  iacProjectOperatorPermissions,
  iacProjectPlannerPermissions,
  iacProjectViewerPermissions
} from "./permissions/iac-roles";

export const iacBuiltInRoles = {
  [ProjectMembershipRole.Admin]: iacProjectAdminPermissions,
  [ProjectMembershipRole.IacOperator]: iacProjectOperatorPermissions,
  [ProjectMembershipRole.IacPlanner]: iacProjectPlannerPermissions,
  [ProjectMembershipRole.Viewer]: iacProjectViewerPermissions,
  [ProjectMembershipRole.NoAccess]: []
};

// The generic `member` role is not offered here and grants nothing: it has no meaning between Planner and Operator.
export const iacProjectRoles = new StandardProjectRoles(ProjectType.IacManagement, iacBuiltInRoles);
