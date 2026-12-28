import { buildAccessControl } from "@app/domains/platform/access-control/ce/testing/build-access-control";
import { buildOrganizations } from "@app/domains/platform/organizations/ce/testing/build-organizations";

import { buildUserAccounts } from "../../testing/build-user-accounts";

const arrange = () => {
  const accessControl = buildAccessControl();
  const { orgPermissionService } = buildOrganizations(accessControl);
  const accounts = buildUserAccounts({ ...accessControl, orgPermissionService });
  const me = accounts.userStore.add({ username: "ada@example.com" });
  return { ...accounts, me };
};

describe("UserActionService.recordAction", () => {
  test("should record an action once and return the first record again", async () => {
    // Setup
    const { userActionService, userActionStore, me } = arrange();
    const first = await userActionService.recordAction({ userId: me.id, action: "first_login" });

    // Action
    const second = await userActionService.recordAction({ userId: me.id, action: "first_login" });

    // Assert
    expect(second).toEqual(first);
    expect(userActionStore.count()).toBe(1);
    expect(await userActionService.findAction({ userId: me.id, action: "first_login" })).toEqual(first);
  });
});
