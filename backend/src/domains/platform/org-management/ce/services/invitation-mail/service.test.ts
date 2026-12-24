import { SmtpTemplates } from "@app/domains/lib/mail";
import { FakeMailer } from "@app/domains/lib/mail/testing/fake-mailer";

import { InvitationMailService } from "./service";

const arrange = ({ siteUrl }: { siteUrl?: string } = {}) => {
  const mailer = new FakeMailer();
  const service = new InvitationMailService(
    mailer,
    { findOrgAuthMethods: async () => new Map() },
    { siteUrl, isSmtpConfigured: true }
  );
  return { service, mailer };
};

describe("InvitationMailService.sendOrgAssignment", () => {
  test("should tell the new admin who added them and link to the org's login", async () => {
    // Setup
    const { service, mailer } = arrange({ siteUrl: "https://app.example.com" });

    // Action
    await service.sendOrgAssignment({
      recipient: "ada@example.com",
      inviter: { firstName: "Root", email: "root@example.com" },
      organization: { id: "org-1", name: "Acme" }
    });

    // Assert
    expect(mailer.sent).toEqual([
      {
        template: SmtpTemplates.OrgAssignment,
        subjectLine: "You've been added to an Infisical organization",
        recipients: ["ada@example.com"],
        substitutions: {
          inviterFirstName: "Root",
          inviterUsername: "root@example.com",
          organizationName: "Acme",
          callback_url: "https://app.example.com/login?org_id=org-1"
        }
      }
    ]);
  });
});

describe("InvitationMailService.signupInviteUrl", () => {
  test("should encode the address and stay a relative link without a site URL", () => {
    // Setup
    const { service } = arrange();

    // Action
    const url = service.signupInviteUrl("token", "grace+1@example.com", "org-1");

    // Assert
    expect(url).toBe("/signupinvite?token=token&to=grace%2B1%40example.com&organization_id=org-1");
  });
});
