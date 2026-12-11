import { OrgMembershipRole, OrgMembershipStatus } from "@app/db/schemas";
import { crypto } from "@app/lib/crypto/cryptography";

import { buildInvitations } from "../../testing/build-invitations";

vi.mock("@app/lib/logger", () => ({
  logger: { info: vi.fn(), error: vi.fn(), warn: vi.fn(), debug: vi.fn() }
}));

vi.mock("@app/lib/delay", () => ({ delay: async () => {} }));

beforeAll(async () => {
  process.env.FIPS_ENABLED = "false";
  await crypto.initialize(async () => null);
});

afterAll(() => {
  delete process.env.FIPS_ENABLED;
});

describe("InvitationReminderService.notifyInvitedUsers", () => {
  test("should remind invitations a week old and stamp only those mailed", async () => {
    // Setup
    const { invitationReminderService, root, userStore, addMember, memberOf, mailer } = await buildInvitations();
    const weekOld = new Date(Date.now() - 8 * 24 * 60 * 60 * 1000);
    const bob = userStore.add({ email: "bob@example.com", username: "bob@example.com" });
    const fresh = userStore.add({ email: "fresh@example.com", username: "fresh@example.com" });
    await addMember(root.id, bob.id, OrgMembershipRole.Member, {
      status: OrgMembershipStatus.Invited,
      inviteEmail: "bob@example.com",
      createdAt: weekOld
    });
    await addMember(root.id, fresh.id, OrgMembershipRole.Member, {
      status: OrgMembershipStatus.Invited,
      inviteEmail: "fresh@example.com"
    });

    // Action
    await invitationReminderService.notifyInvitedUsers();

    // Assert
    expect(mailer.sent).toHaveLength(1);
    expect(mailer.sent[0]).toMatchObject({
      subjectLine: "Reminder: You have been invited to Corp on Infisical",
      recipients: ["bob@example.com"],
      substitutions: { organizationName: "Corp" }
    });
    expect((await memberOf(root.id, bob.id))?.toJSON().lastInvitedAt).toBeTruthy();
    expect((await memberOf(root.id, fresh.id))?.toJSON().lastInvitedAt).toBeFalsy();
  });

  test("should not stamp an invitation whose reminder failed to send", async () => {
    // Setup
    const { invitationReminderService, root, userStore, addMember, memberOf, mailer } = await buildInvitations();
    const bob = userStore.add({ email: "bob@example.com", username: "bob@example.com" });
    await addMember(root.id, bob.id, OrgMembershipRole.Member, {
      status: OrgMembershipStatus.Invited,
      inviteEmail: "bob@example.com",
      createdAt: new Date(Date.now() - 8 * 24 * 60 * 60 * 1000)
    });
    mailer.failWith = new Error("smtp down");

    // Action
    await invitationReminderService.notifyInvitedUsers();

    // Assert
    expect((await memberOf(root.id, bob.id))?.toJSON().lastInvitedAt).toBeFalsy();
  });
});
