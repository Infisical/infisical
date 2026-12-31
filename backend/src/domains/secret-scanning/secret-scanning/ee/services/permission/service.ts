import { ProjectType } from "@app/db/schemas";
import type { TActorContext } from "@app/domains/lib/actor-context";
import type { ProjectPermission, TProjectPermissionService } from "@app/domains/platform/projects/ce/module";

export type TGetSecretScanningPermissionInput = { actor: TActorContext; projectId: string };

export type TSecretScanningPermissionService = {
  // Refuses a project of another type.
  getSecretScanningPermission(input: TGetSecretScanningPermissionInput): Promise<ProjectPermission>;
};

export class SecretScanningPermissionService implements TSecretScanningPermissionService {
  constructor(private readonly projectPermissionService: TProjectPermissionService) {}

  getSecretScanningPermission({ actor, projectId }: TGetSecretScanningPermissionInput): Promise<ProjectPermission> {
    return this.projectPermissionService.getProjectPermission({
      actor,
      projectId,
      type: ProjectType.SecretScanning
    });
  }
}
