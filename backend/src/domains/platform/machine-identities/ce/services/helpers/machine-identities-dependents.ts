import { TFolderGrantPermissions, TMachineIdentitiesDependents, TProjectMemberPolicy } from "../dependencies";

const NEVER_REGISTERED =
  "Machine Identities' dependents were never registered. Call machineIdentities.register in createDomains before machineIdentities.start.";

// Secrets Management is built after this domain, so createDomains fills this in once (MachineIdentitiesModule.register).
// Services hold the view below from construction and only read through it while a request runs, which is always after
// register.
export class MachineIdentitiesDependents {
  private registered: TMachineIdentitiesDependents | null = null;

  register(dependents: TMachineIdentitiesDependents): void {
    if (this.registered) throw new Error("Machine Identities' dependents were already registered");
    this.registered = dependents;
  }

  assertRegistered(): void {
    this.require();
  }

  readonly folderGrantPermissions: TFolderGrantPermissions = {
    getProjectPermissionWithFolderGrants: async (input) =>
      this.require().folderGrantPermissions.getProjectPermissionWithFolderGrants(input),
    getFolderGrantPermissions: async (input) => this.require().folderGrantPermissions.getFolderGrantPermissions(input)
  };

  readonly projectMemberPolicy: TProjectMemberPolicy = {
    assertAllowsRoleSlugs: (projectType, roles) =>
      this.require().projectMemberPolicy.assertAllowsRoleSlugs(projectType, roles),
    retainAdminIn: (project) => this.require().projectMemberPolicy.retainAdminIn(project)
  };

  private require(): TMachineIdentitiesDependents {
    if (!this.registered) throw new Error(NEVER_REGISTERED);
    return this.registered;
  }
}
