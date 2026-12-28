import { TRetainRole } from "@app/domains/platform/access-control/ce/module";

import { TFolderGrantPermissions, TProjectMemberPolicy } from "../dependencies";
import { MachineIdentitiesDependents } from "./machine-identities-dependents";

const folderGrantPermissions = (getFolderGrantPermissions = vi.fn(async () => [])): TFolderGrantPermissions => ({
  getProjectPermissionWithFolderGrants: vi.fn(async () => ({}) as never),
  getFolderGrantPermissions
});

const projectMemberPolicy: TProjectMemberPolicy = {
  assertAllowsRoleSlugs: vi.fn(),
  retainAdminIn: vi.fn(() => undefined)
};

describe("MachineIdentitiesDependents.register", () => {
  test("should serve the registered folder grant permissions", async () => {
    // Setup
    const dependents = new MachineIdentitiesDependents();
    const getFolderGrantPermissions = vi.fn(async () => []);
    dependents.register({
      folderGrantPermissions: folderGrantPermissions(getFolderGrantPermissions),
      projectMemberPolicy
    });

    // Action
    const found = await dependents.folderGrantPermissions.getFolderGrantPermissions({
      target: {} as never,
      projectId: "p",
      grants: {} as never
    });

    // Assert
    expect(found).toEqual([]);
    expect(getFolderGrantPermissions).toHaveBeenCalledTimes(1);
    expect(() => dependents.assertRegistered()).not.toThrow();
  });

  test("should serve the registered project member policy", () => {
    // Setup
    const dependents = new MachineIdentitiesDependents();
    const retainAdmin = { role: "admin", refusal: "keep one" } as TRetainRole;
    const retainAdminIn = vi.fn(() => retainAdmin);
    dependents.register({
      folderGrantPermissions: folderGrantPermissions(),
      projectMemberPolicy: { assertAllowsRoleSlugs: vi.fn(), retainAdminIn }
    });

    // Action
    const retained = dependents.projectMemberPolicy.retainAdminIn({ id: "p", type: "pam" });

    // Assert
    expect(retained).toBe(retainAdmin);
    expect(retainAdminIn).toHaveBeenCalledWith({ id: "p", type: "pam" });
  });

  test("should refuse a second registration", () => {
    // Setup
    const dependents = new MachineIdentitiesDependents();
    dependents.register({ folderGrantPermissions: folderGrantPermissions(), projectMemberPolicy });

    // Action
    const act = () => dependents.register({ folderGrantPermissions: folderGrantPermissions(), projectMemberPolicy });

    // Assert
    expect(act).toThrow("Machine Identities' dependents were already registered");
  });

  test("should refuse to read before registration", async () => {
    // Setup
    const dependents = new MachineIdentitiesDependents();

    // Action
    const read = dependents.folderGrantPermissions.getProjectPermissionWithFolderGrants({
      actor: {} as never,
      projectId: "p"
    });

    // Assert
    await expect(read).rejects.toThrow("Machine Identities' dependents were never registered");
    expect(() => dependents.assertRegistered()).toThrow("Machine Identities' dependents were never registered");
  });
});
