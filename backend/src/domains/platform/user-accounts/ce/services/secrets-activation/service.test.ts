import { AccessScope, OrgMembershipRole, OrgMembershipStatus } from "@app/db/schemas";
import { buildAccessControl } from "@app/domains/platform/access-control/ce/testing/build-access-control";
import {
  actorContext,
  actorOrg,
  userPrincipal
} from "@app/domains/platform/organizations/ce/testing/actor-context-fixture";
import { buildOrganizations } from "@app/domains/platform/organizations/ce/testing/build-organizations";
import { FakeOrganizationsService } from "@app/domains/platform/organizations/ce/testing/fake-organizations-service";

import { buildUserAccounts } from "../../testing/build-user-accounts";

const DAY = 24 * 60 * 60 * 1000;

const arrange = async ({
  role = OrgMembershipRole.Admin,
  orgAgeDays = 1,
  memberCount = 1,
  ghostCount = 0
}: { role?: string; orgAgeDays?: number; memberCount?: number; ghostCount?: number } = {}) => {
  const accessControl = buildAccessControl();
  const { organizationStore, orgPermissionService } = buildOrganizations(accessControl);
  const organizationsService = new FakeOrganizationsService();
  const accounts = buildUserAccounts({
    ...accessControl,
    orgPermissionService,
    organizationsService,
    secretsActivation: { orgMaxAgeMonths: 3, orgMaxMembers: 5 }
  });
  const org = actorOrg();
  organizationStore.add(org);
  organizationsService.createdAt.set(org.id, new Date(Date.now() - orgAgeDays * DAY));
  const principal = userPrincipal();
  const member = (userId: string, roles = [{ role: OrgMembershipRole.Member as string }]) =>
    accessControl.seed.membership({
      scope: AccessScope.Organization,
      orgId: org.id,
      actor: { userId },
      status: OrgMembershipStatus.Accepted,
      roles
    });
  accounts.userStore.add({ id: principal.id });
  await member(principal.id, [{ role }]);
  for (let i = 1; i < memberCount; i += 1) {
    // eslint-disable-next-line no-await-in-loop
    await member(accounts.userStore.add().id);
  }
  for (let i = 0; i < ghostCount; i += 1) {
    // eslint-disable-next-line no-await-in-loop
    await member(accounts.userStore.add({ isGhost: true }).id);
  }
  return { ...accounts, org, principal, actor: actorContext({ principal, org }) };
};

describe("SecretsActivationService.checkStatus", () => {
  test("should show nothing to a member who cannot invite others", async () => {
    // Setup
    const { secretsActivationService, secretsActivationStore, actor, org, principal } = await arrange({
      role: OrgMembershipRole.NoAccess
    });

    // Action
    const status = await secretsActivationService.checkStatus({ actor });

    // Assert
    expect(status).toEqual({ shouldShowActivation: false, stage: null, activation: null });
    expect(secretsActivationStore.get({ userId: principal.id, orgId: org.id })).toBeUndefined();
  });

  test("should show nothing in an org both older and larger than the limits", async () => {
    // Setup
    const { secretsActivationService, actor } = await arrange({ orgAgeDays: 200, memberCount: 5 });

    // Action
    const status = await secretsActivationService.checkStatus({ actor });

    // Assert
    expect(status.shouldShowActivation).toBe(false);
  });

  test("should not count ghost users toward an old org's size", async () => {
    // Setup
    const { secretsActivationService, actor } = await arrange({ orgAgeDays: 200, memberCount: 4, ghostCount: 2 });

    // Action
    const status = await secretsActivationService.checkStatus({ actor });

    // Assert
    expect(status).toMatchObject({ shouldShowActivation: true, stage: "FIRST_SECRET" });
  });

  test("should start at the first secret in a new org, however large", async () => {
    // Setup
    const { secretsActivationService, actor } = await arrange({ orgAgeDays: 1, memberCount: 6 });

    // Action
    const status = await secretsActivationService.checkStatus({ actor });

    // Assert
    expect(status).toMatchObject({ shouldShowActivation: true, stage: "FIRST_SECRET" });
  });

  test("should start at the first secret in an old org that is still small", async () => {
    // Setup
    const { secretsActivationService, actor } = await arrange({ orgAgeDays: 200, memberCount: 4 });

    // Action
    const status = await secretsActivationService.checkStatus({ actor });

    // Assert
    expect(status).toMatchObject({ shouldShowActivation: true, stage: "FIRST_SECRET" });
    expect(status.activation?.firstSecretCreatedAt).toBeInstanceOf(Date);
  });

  test("should show nothing on a second check before three days pass", async () => {
    // Setup
    const { secretsActivationService, actor } = await arrange();
    await secretsActivationService.checkStatus({ actor });

    // Action
    const status = await secretsActivationService.checkStatus({ actor });

    // Assert
    expect(status).toMatchObject({ shouldShowActivation: false, stage: null });
    expect(status.activation?.firstSecretCreatedAt).toBeInstanceOf(Date);
  });

  test("should move to the three-day stage and save it", async () => {
    // Setup
    const { secretsActivationService, secretsActivationStore, actor, org, principal } = await arrange();
    await secretsActivationService.checkStatus({ actor });
    const row = secretsActivationStore.get({ userId: principal.id, orgId: org.id })!;
    secretsActivationStore.put({ ...row, firstSecretCreatedAt: new Date(Date.now() - 3 * DAY - 1000) });

    // Action
    const status = await secretsActivationService.checkStatus({ actor });

    // Assert
    expect(status.stage).toBe("THREE_DAYS");
    expect(secretsActivationStore.get({ userId: principal.id, orgId: org.id })?.returnedAfterThreeDaysAt).toEqual(
      status.activation?.returnedAfterThreeDaysAt
    );
  });
});
