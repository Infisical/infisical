import {
  actorContext,
  actorOrg,
  userPrincipal
} from "@app/domains/platform/organizations/ce/testing/actor-context-fixture";

import { ProjectPermission } from "../../models/project-permission";
import { FolderGrantPermissionsRegistration } from "./folder-grant-permissions-registration";

describe("FolderGrantPermissionsRegistration", () => {
  test("should refuse to answer before Secrets registers, and refuse a second registration", async () => {
    // Setup
    const registration = new FolderGrantPermissionsRegistration();
    const permissions = { getProjectPermissionWithFolderGrants: async () => ({}) as ProjectPermission };

    // Action
    let beforeRegistering: unknown;
    try {
      await registration.getProjectPermissionWithFolderGrants({
        actor: actorContext({ principal: userPrincipal({ id: "user-1" }), org: actorOrg() }),
        projectId: "project-1"
      });
    } catch (error) {
      beforeRegistering = error;
    }
    registration.register(permissions);
    const registerAgain = () => registration.register(permissions);

    // Assert
    expect((beforeRegistering as Error).message).toContain("never registered");
    expect(registerAgain).toThrow("already registered");
  });
});
