import { ProjectType } from "@app/db/schemas";
import { TProjectPermissionService } from "@app/domains/platform/projects/ce/module";

import {
  TAgentVaultPermissionService,
  TAgentVaultPermission,
  TGetAgentVaultPermissionInput
} from "../../../ce/services/dependencies";

export class AgentVaultPermissionService implements TAgentVaultPermissionService {
  constructor(private readonly projectPermissionService: TProjectPermissionService) {}

  async getAgentVaultPermission({ actor, projectId }: TGetAgentVaultPermissionInput): Promise<TAgentVaultPermission> {
    const permission = await this.projectPermissionService.getProjectPermission({
      actor,
      projectId,
      type: ProjectType.AgentVault
    });
    return { permission };
  }
}
