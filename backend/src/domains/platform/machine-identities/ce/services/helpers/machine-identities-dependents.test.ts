import { TFolderGrantPermissions } from "../dependencies";
import { MachineIdentitiesDependents } from "./machine-identities-dependents";

const folderGrantPermissions = (getFolderGrantPermissions = vi.fn(async () => [])): TFolderGrantPermissions => ({
  getProjectPermissionWithFolderGrants: vi.fn(async () => ({}) as never),
  getFolderGrantPermissions
});

describe("MachineIdentitiesDependents.register", () => {
  test("should serve the registered folder grant permissions", async () => {
    // Setup
    const dependents = new MachineIdentitiesDependents();
    const getFolderGrantPermissions = vi.fn(async () => []);
    dependents.register({ folderGrantPermissions: folderGrantPermissions(getFolderGrantPermissions) });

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

  test("should refuse a second registration", () => {
    // Setup
    const dependents = new MachineIdentitiesDependents();
    dependents.register({ folderGrantPermissions: folderGrantPermissions() });

    // Action
    const act = () => dependents.register({ folderGrantPermissions: folderGrantPermissions() });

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
