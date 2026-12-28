import { buildAccessControl } from "@app/domains/platform/access-control/ce/testing/build-access-control";
import { buildOrganizations } from "@app/domains/platform/organizations/ce/testing/build-organizations";

import { buildUserAccounts } from "../../testing/build-user-accounts";

const arrange = () => {
  const accessControl = buildAccessControl();
  const { orgPermissionService } = buildOrganizations(accessControl);
  const { inviteeAccountService, userStore } = buildUserAccounts({ ...accessControl, orgPermissionService });
  return { service: inviteeAccountService, userStore };
};

describe("InviteeAccountService.provisionInvitees", () => {
  test("should reuse the account that holds an address and create the rest as invited, in order", async () => {
    // Setup
    const { service, userStore } = arrange();
    const holder = userStore.add({ email: "bob@example.com", username: "bob@example.com", isAccepted: true });

    // Action
    const users = await service.provisionInvitees(["bob@example.com", "eve@example.com"]);

    // Assert
    expect(users[0].id).toBe(holder.id);
    expect(users[1]).toMatchObject({ username: "eve@example.com", isAccepted: false });
    expect(userStore.hasKeyRow(holder.id)).toBe(false);
    expect(userStore.hasKeyRow(users[1].id)).toBe(true);
  });
});

describe("InviteeAccountService.within", () => {
  test("should reuse the account that holds an address and create the rest as invited", async () => {
    // Setup
    const { service, userStore } = arrange();
    const bob = userStore.add({ email: "bob@example.com", username: "bob@example.com", isAccepted: true });

    // Action
    const users = await service.within({} as never).findOrCreateInvitees(["bob@example.com", "eve@example.com"]);

    // Assert
    expect(users[0].id).toBe(bob.id);
    expect(users[1]).toMatchObject({ username: "eve@example.com", isAccepted: false });
    expect(userStore.hasKeyRow(bob.id)).toBe(false);
    expect(userStore.hasKeyRow(users[1].id)).toBe(true);
  });
});
