import { EntityNotFoundError, ExternalSystemError } from "@app/domains/lib/errors";
import { buildAccessControl } from "@app/domains/platform/access-control/ce/testing/build-access-control";
import { buildOrganizations } from "@app/domains/platform/organizations/ce/testing/build-organizations";
import { FakeOrganizationsService } from "@app/domains/platform/organizations/ce/testing/fake-organizations-service";

import { buildUserAccounts } from "../../testing/build-user-accounts";

const arrange = () => {
  const accessControl = buildAccessControl();
  const { orgPermissionService } = buildOrganizations(accessControl);
  return buildUserAccounts({
    ...accessControl,
    orgPermissionService,
    organizationsService: new FakeOrganizationsService()
  });
};

describe("UserEngagementService.fileWish", () => {
  test("should file the wish under the user's name and org", async () => {
    // Setup
    const { userEngagementService, userStore, engagementClient } = arrange();
    const user = userStore.add({ firstName: "Ada", lastName: "Lovelace", email: "ada@example.com" });

    // Action
    await userEngagementService.fileWish({ userId: user.id, orgId: "acme", text: "<p>dark mode</p>" });

    // Assert
    expect(engagementClient.wishes).toEqual([
      {
        title: "New Wish From: Ada Lovelace (org acme)",
        bodyHtml: "<p>dark mode</p>",
        requesterEmail: "ada@example.com",
        requesterName: "Ada Lovelace (org acme)"
      }
    ]);
  });

  test("should refuse a user that does not exist", async () => {
    // Setup
    const { userEngagementService, engagementClient } = arrange();

    // Action
    const result = userEngagementService.fileWish({
      userId: "00000000-0000-0000-0000-000000000000",
      orgId: "acme",
      text: "wish"
    });

    // Assert
    await expect(result).rejects.toBeInstanceOf(EntityNotFoundError);
    expect(engagementClient.wishes).toEqual([]);
  });

  test("should refuse when Pylon is not configured", async () => {
    // Setup
    const { userEngagementService, userStore, engagementClient } = arrange();
    engagementClient.configured = false;
    const user = userStore.add();

    // Action
    const result = userEngagementService.fileWish({ userId: user.id, orgId: "acme", text: "wish" });

    // Assert
    await expect(result).rejects.toBeInstanceOf(ExternalSystemError);
    await expect(result).rejects.toThrow("Pylon is not configured.");
  });
});
