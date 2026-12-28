import { RuleViolationError } from "@app/domains/lib/errors";
import { FakeLicenseService } from "@app/domains/platform/license/ce/testing/fake-license-service";

import { InviteSeats } from "./invite-seats";

const ORG_ID = "00000000-0000-4000-8000-000000000001";

const planWith = (identityLimit: number | null) => {
  const licenseService = new FakeLicenseService();
  licenseService.setPlan(ORG_ID, { identityLimit });
  return licenseService.getPlan(ORG_ID);
};

describe("InviteSeats.assertRoom", () => {
  test("should let invitees fill the seats left", async () => {
    // Setup
    const plan = await planWith(5);

    // Action
    const result = () => InviteSeats.assertRoom(plan, 3, 2);

    // Assert
    expect(result).not.toThrow();
  });

  test("should refuse invitees the seats left cannot hold and say how many fit", async () => {
    // Setup
    const plan = await planWith(5);

    // Action
    const result = () => InviteSeats.assertRoom(plan, 3, 3);

    // Assert
    expect(result).toThrow(
      new RuleViolationError({
        name: "InviteUser",
        message:
          "Organizations on the free plan can have up to 5 members and machine identities, and pending invitations count toward that. This organization has 2 left, so invite at most 2 more people, revoke a pending invitation, or upgrade your plan to add more."
      })
    );
  });

  test("should tell a full org to revoke a pending invitation", async () => {
    // Setup
    const plan = await planWith(5);

    // Action
    const result = () => InviteSeats.assertRoom(plan, 5, 1);

    // Assert
    expect(result).toThrow(
      "Organizations on the free plan can have up to 5 members and machine identities, and pending invitations count toward that. This organization has none left. Revoke a pending invitation or upgrade your plan to add more."
    );
  });

  test("should allow anything when nothing is added or the plan has no identity limit", async () => {
    // Setup
    const limited = await planWith(5);
    const unlimited = await planWith(null);

    // Action
    const results = [() => InviteSeats.assertRoom(limited, 9, 0), () => InviteSeats.assertRoom(unlimited, 9, 4)];

    // Assert
    results.forEach((result) => expect(result).not.toThrow());
  });
});

describe("InviteSeats.assertNotFull", () => {
  test("should refuse an org already past its identity limit", async () => {
    // Setup
    const plan = await planWith(5);

    // Action
    const results = [() => InviteSeats.assertNotFull(plan, 4), () => InviteSeats.assertNotFull(plan, 6)];

    // Assert
    expect(results[0]).not.toThrow();
    expect(results[1]).toThrow(
      "Failed to invite member due to member limit reached. Upgrade plan to invite more members."
    );
  });
});
