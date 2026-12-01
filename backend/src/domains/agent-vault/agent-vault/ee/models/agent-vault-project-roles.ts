import { ProjectMembershipRole, ProjectType } from "@app/db/schemas";
import { Grant } from "@app/domains/platform/access-control/ce/module";
import { TProjectRoles, TProjectRule } from "@app/domains/platform/projects/ce/module";

import { agentVaultProjectAdminPermissions } from "./permissions/agent-vault-roles";

// Agent Vault's built-in roles are Admin and No Access. A custom role is exactly its own rules, as in any other
// project, so a role that should start sessions has to say so. Any other slug grants nothing, including a Member row
// the role migration has not converted yet.
export class AgentVaultProjectRoles implements TProjectRoles {
  readonly projectType = ProjectType.AgentVault;

  private readonly adminRules = agentVaultProjectAdminPermissions;

  private readonly noRules: TProjectRule[] = [];

  rulesFor(grant: Grant): TProjectRule[] {
    if (grant.isBuiltIn(ProjectMembershipRole.Admin)) return this.adminRules;
    if (grant.isCustom()) return grant.customRules<TProjectRule>();
    return this.noRules;
  }
}
