import type { TActorContext } from "@app/domains/lib/actor-context";

import { TProjectFolderGrantPermissions } from "../dependencies";

// Secrets is built after Projects, so it registers its folder-grant-aware project permission here once from
// createDomains (ProjectsEeModule.registerFolderGrantPermissions). Nothing reads it while domains are being built.
export class FolderGrantPermissionsRegistration implements TProjectFolderGrantPermissions {
  private permissions: TProjectFolderGrantPermissions | null = null;

  register(permissions: TProjectFolderGrantPermissions): void {
    if (this.permissions) throw new Error("Projects' folder grant permissions were already registered");
    this.permissions = permissions;
  }

  isRegistered(): boolean {
    return this.permissions !== null;
  }

  getProjectPermissionWithFolderGrants(input: { actor: TActorContext; projectId: string }) {
    if (!this.permissions) {
      throw new Error(
        "Projects' folder grant permissions were never registered. Call registerFolderGrantPermissions in createDomains."
      );
    }
    return this.permissions.getProjectPermissionWithFolderGrants(input);
  }
}
