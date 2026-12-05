import { buildAccessControl } from "@app/domains/platform/access-control/ce/testing/build-access-control";
import { buildOrganizations } from "@app/domains/platform/organizations/ce/testing/build-organizations";

import { User } from "../../models/user";
import { buildUserAccounts } from "../../testing/build-user-accounts";

const arrange = () => {
  const accessControl = buildAccessControl();
  const { orgPermissionService } = buildOrganizations(accessControl);
  const { inviteeAccountService, userStore } = buildUserAccounts({ ...accessControl, orgPermissionService });
  return { service: inviteeAccountService, userStore };
};

describe("InviteeAccountService.provisionInvitees", () => {
  test("should touch the unaccepted accounts, then find or create one per new address, in that order", async () => {
    // Setup
    const { service, userStore } = arrange();
    const unaccepted = User.restore(
      userStore.add({ email: "ann@example.com", username: "ann@example.com", isAccepted: false })
    );
    const holder = userStore.add({ email: "bob@example.com", username: "bob@example.com", isAccepted: true });
    const touch = vi.spyOn(userStore, "findOrInsertInvited");

    // Action
    const users = await service.provisionInvitees({
      unaccepted: [unaccepted],
      emails: ["bob@example.com", "eve@example.com"]
    });

    // Assert
    expect(users.map((user) => user.id).slice(0, 2)).toEqual([unaccepted.id, holder.id]);
    expect(users[2]).toMatchObject({ username: "eve@example.com", isAccepted: false });
    expect(touch.mock.calls.map(([user]) => user.username)).toEqual([
      "ann@example.com",
      "bob@example.com",
      "eve@example.com"
    ]);
    expect(userStore.hasKeyRow(holder.id)).toBe(false);
    expect(userStore.hasKeyRow(users[2].id)).toBe(true);
  });

  test("should create again an unaccepted account the sweep deleted in the meantime", async () => {
    // Setup
    const { service, userStore } = arrange();
    const swept = User.restore(
      userStore.add({ email: "ann@example.com", username: "ann@example.com", isAccepted: false })
    );
    await userStore.deleteByIds([swept.id]);

    // Action
    const [recreated] = await service.provisionInvitees({ unaccepted: [swept], emails: [] });

    // Assert
    expect(recreated.id).not.toBe(swept.id);
    expect(recreated).toMatchObject({ username: "ann@example.com", isAccepted: false });
    expect(userStore.hasKeyRow(recreated.id)).toBe(true);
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
