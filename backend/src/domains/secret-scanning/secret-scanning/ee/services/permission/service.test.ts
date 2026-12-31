import { ProjectType } from "@app/db/schemas";
import type { TActorContext } from "@app/domains/lib/actor-context";
import type { ProjectPermission, TProjectPermissionService } from "@app/domains/platform/projects/ce/module";

import { SecretScanningPermissionService } from "./service";

describe("SecretScanningPermissionService.getSecretScanningPermission", () => {
  test("should ask for the actor's permission in a Secret Scanning project", async () => {
    // Setup
    const actor = { org: { id: "org-1" } } as TActorContext;
    const permission = {} as ProjectPermission;
    const getProjectPermission = vi.fn(async () => permission);
    const service = new SecretScanningPermissionService({
      getProjectPermission
    } as unknown as TProjectPermissionService);

    // Action
    const result = await service.getSecretScanningPermission({ actor, projectId: "project-1" });

    // Assert
    expect(result).toBe(permission);
    expect(getProjectPermission).toHaveBeenCalledWith({
      actor,
      projectId: "project-1",
      type: ProjectType.SecretScanning
    });
  });
});
