import { ProjectType } from "@app/db/schemas";
import { TProjectPermissionService } from "@app/domains/platform/projects/ce/module";

import {
  TAccessBundlePermissionService,
  TAgentVaultPermission,
  TGetAccessBundlePermissionInput
} from "../../../ce/services/dependencies";

export class AccessBundlePermissionService implements TAccessBundlePermissionService {
  constructor(private readonly projectPermissionService: TProjectPermissionService) {}

  async getAgentVaultPermission({ actor, projectId }: TGetAccessBundlePermissionInput): Promise<TAgentVaultPermission> {
    const permission = await this.projectPermissionService.getProjectPermission({
      actor,
      projectId,
      type: ProjectType.AgentVault
    });
    return { permission };
  }
}
