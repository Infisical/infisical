import { MachineIdentitiesModule, TMachineIdentitiesDeps } from "./module";

const buildModule = () =>
  new MachineIdentitiesModule({
    db: {},
    keyStore: {},
    config: {
      authSecret: "secret",
      maxMachineIdentityTokenAgeSeconds: 7_776_000,
      legacyAccessTokenExpirationEnforcedAt: new Date("2026-05-04T00:00:00.000Z")
    }
  } as unknown as TMachineIdentitiesDeps);

const folderGrantPermissions = {
  getProjectPermissionWithFolderGrants: async () => ({}) as never,
  getFolderGrantPermissions: async () => []
};

const projectMemberPolicy = {
  assertAllowsRoleSlugs: () => {},
  retainAdminIn: () => undefined
};

describe("MachineIdentitiesModule.start", () => {
  test("should refuse to start before register", () => {
    // Setup
    const machineIdentities = buildModule();

    // Action
    const start = () => machineIdentities.start();

    // Assert
    expect(start).toThrow("Machine Identities' dependents were never registered");
  });

  test("should start once after register and again only after stop", () => {
    // Setup
    const machineIdentities = buildModule();
    machineIdentities.register({ folderGrantPermissions, projectMemberPolicy });

    // Action
    machineIdentities.start();
    const second = () => machineIdentities.start();

    // Assert
    expect(second).toThrow("Machine Identities was already started");
    machineIdentities.stop();
    expect(() => machineIdentities.start()).not.toThrow();
  });
});

describe("MachineIdentitiesModule.register", () => {
  test("should refuse a second registration", () => {
    // Setup
    const machineIdentities = buildModule();
    machineIdentities.register({ folderGrantPermissions, projectMemberPolicy });

    // Action
    const again = () => machineIdentities.register({ folderGrantPermissions, projectMemberPolicy });

    // Assert
    expect(again).toThrow("Machine Identities' dependents were already registered");
  });
});
