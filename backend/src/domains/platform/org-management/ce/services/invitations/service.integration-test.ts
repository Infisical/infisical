import { AccessScope, OrgMembershipRole, OrgMembershipStatus, TableName } from "@app/db/schemas";
import { RuleViolationError } from "@app/domains/lib/errors";
import { setupIntegration } from "@app/domains/lib/testing/integration";
import { FakeLicenseService } from "@app/domains/platform/license/ce/testing/fake-license-service";
import {
  actorContext,
  actorOrg,
  userPrincipal
} from "@app/domains/platform/organizations/ce/testing/actor-context-fixture";
import { crypto } from "@app/lib/crypto/cryptography";

import { buildOrgManagementModule } from "../../testing/org-management-module";

vi.mock("@app/lib/logger", () => ({
  logger: { info: vi.fn(), error: vi.fn(), warn: vi.fn(), debug: vi.fn() }
}));

describe("InvitationService on Postgres", () => {
  const h = setupIntegration();

  beforeAll(async () => {
    process.env.FIPS_ENABLED = "false";
    await crypto.initialize(async () => null);
  });

  afterAll(() => {
    delete process.env.FIPS_ENABLED;
  });

  // A free cloud org with one seat, held by its admin, so Organizations refuses any new member.
  const arrange = async () => {
    const licenseService = new FakeLicenseService();
    const { orgManagement } = buildOrgManagementModule(h.db, {
      licenseService,
      invitations: { isCloud: true }
    });
    const org = await h.factories.organization();
    const admin = await h.factories.user();
    await h.factories.orgMembership({ orgId: org.id, userId: admin.id, role: OrgMembershipRole.Admin });
    licenseService.setPlan(org.id, { identityLimit: 1 });
    const actor = actorContext({
      principal: userPrincipal({ id: admin.id }),
      org: actorOrg({ id: org.id, name: org.name })
    });
    const userRow = (email: string) => h.db(TableName.Users).where({ username: email }).first();
    const memberships = (userId: string) =>
      h.db(TableName.Membership).where({ scope: AccessScope.Organization, scopeOrgId: org.id, actorUserId: userId });
    return {
      invitationService: orgManagement.invitationService,
      licenseService,
      org,
      actor,
      userRow,
      memberships
    };
  };

  test("should keep the account when Organizations refuses the membership, and reuse it on retry", async () => {
    // Setup
    const { invitationService, licenseService, org, actor, userRow, memberships } = await arrange();
    const email = `refused-${Date.now()}@corp.com`;
    const refused = invitationService.inviteToOrg({ actor, usernames: [email] });
    await expect(refused).rejects.toThrow(RuleViolationError);
    const left = (await userRow(email))!;
    const membershipsLeft = await memberships(left.id);
    licenseService.setPlan(org.id, { identityLimit: 10 });

    // Action
    await invitationService.inviteToOrg({ actor, usernames: [email] });

    // Assert
    expect(left).toMatchObject({ isAccepted: false });
    expect(membershipsLeft).toEqual([]);
    const after = (await userRow(email))!;
    expect(after.id).toBe(left.id);
    expect(await memberships(left.id)).toEqual([
      expect.objectContaining({ status: OrgMembershipStatus.Invited, inviteEmail: email })
    ]);
    expect(await h.db(TableName.UserEncryptionKey).where({ userId: left.id })).toHaveLength(1);
  });

  test("should create one account and one membership for concurrent invitations of one address", async () => {
    // Setup
    const { invitationService, licenseService, org, actor, userRow, memberships } = await arrange();
    licenseService.setPlan(org.id, { identityLimit: 10 });
    const email = `concurrent-${Date.now()}@corp.com`;

    // Action
    const settled = await Promise.allSettled(
      Array.from({ length: 5 }, () => invitationService.inviteToOrg({ actor, usernames: [email] }))
    );

    // Assert
    expect(settled.every((outcome) => outcome.status === "fulfilled")).toBe(true);
    const user = (await userRow(email))!;
    expect(await h.db(TableName.Users).where({ username: email })).toHaveLength(1);
    expect(await memberships(user.id)).toHaveLength(1);
  });
});
