import { AccessScope, OrgMembershipRole } from "@app/db/schemas";
import { PermissionDeniedError, StateConflictError } from "@app/domains/lib/errors";
import { Actor } from "@app/domains/platform/access-control/ce/module";
import { buildAccessControl } from "@app/domains/platform/access-control/ce/testing/build-access-control";
import { FakeInstanceConfigService } from "@app/domains/platform/instance-config-core/ce/testing/fake-instance-config-service";
import { Meter } from "@app/domains/platform/license/ce/module";
import { FakeLicenseService } from "@app/domains/platform/license/ce/testing/fake-license-service";
import { FakeUsageMeteringService } from "@app/domains/platform/license/ce/testing/fake-usage-metering-service";
import { FakeIdentityService } from "@app/domains/platform/machine-identities/ce/testing/fake-identity-service";
import { actorOrg } from "@app/domains/platform/organizations/ce/testing/actor-context-fixture";
import { buildOrganizations } from "@app/domains/platform/organizations/ce/testing/build-organizations";
import { buildUserAccounts } from "@app/domains/platform/user-accounts/ce/testing/build-user-accounts";
import { crypto } from "@app/lib/crypto/cryptography";

import { InstanceSetupPlan } from "../../models/instance-setup-plan";
import { SetupToken } from "../../models/setup-token";
import { InstanceSetupService } from "./service";

vi.mock("@app/lib/logger", () => ({
  logger: { info: vi.fn(), error: vi.fn(), warn: vi.fn(), debug: vi.fn() }
}));

beforeAll(async () => {
  process.env.FIPS_ENABLED = "false";
  await crypto.initialize(async () => null);
});

afterAll(() => {
  delete process.env.FIPS_ENABLED;
});

const tx = {} as never;
const client = { ip: "127.0.0.1", userAgent: "vitest" };

const consolePlan = (overrides: { password?: string; setupToken?: string } = {}) =>
  InstanceSetupPlan.forConsole({
    email: "ada@example.com",
    password: "Correct-Horse-7!",
    firstName: "Ada",
    ...overrides
  });

const bootstrapPlan = () =>
  InstanceSetupPlan.forBootstrap({ email: "ops@example.com", password: "pw", organizationName: "Ops" });

const arrange = ({ isCloud = false, setupToken }: { isCloud?: boolean; setupToken?: string } = {}) => {
  const accessControl = buildAccessControl();
  const licenseService = new FakeLicenseService();
  const organizations = buildOrganizations({ ...accessControl, licenseService });
  const instanceConfigService = new FakeInstanceConfigService();
  const accounts = buildUserAccounts({
    ...accessControl,
    orgPermissionService: organizations.orgPermissionService,
    actorContextService: organizations.actorContextService,
    ssoSessionService: organizations.ssoSessionService,
    organizationsService: organizations.organizationsService!,
    instanceConfigService,
    licenseService
  });
  const identityService = new FakeIdentityService();
  const usageMeteringService = new FakeUsageMeteringService();
  const bindInstanceLicense = vi.spyOn(licenseService, "bindInstanceLicense");
  const service = new InstanceSetupService(
    instanceConfigService,
    accounts.serverAdminService,
    accounts.credentialService,
    accounts.sessionIssuanceService,
    identityService,
    organizations.orgUserMembershipService!,
    usageMeteringService,
    licenseService,
    SetupToken.of(setupToken),
    isCloud
  );
  const org = actorOrg();
  organizations.organizationStore.add(org);
  return {
    ...accounts,
    accessControl,
    service,
    instanceConfigService,
    identityService,
    usageMeteringService,
    bindInstanceLicense,
    org
  };
};

const markSetUp = async (instanceConfigService: FakeInstanceConfigService) => {
  await instanceConfigService.within().completeSetup({ closeSignUp: false });
  await instanceConfigService.refreshSharedCopy();
};

describe("InstanceSetupService.prepare", () => {
  test("should hash the password of a setup that can go ahead", async () => {
    // Setup
    const { service } = arrange();
    const plan = consolePlan();

    // Action
    const prepared = await service.prepare(plan);

    // Assert
    expect(prepared.plan).toBe(plan);
    expect(await crypto.hashing().compareHash(plan.password, prepared.hashedPassword)).toBe(true);
  });

  test("should refuse an instance that is already set up, before checking the setup token", async () => {
    // Setup
    const { service, instanceConfigService } = arrange({ setupToken: "expected" });
    await markSetUp(instanceConfigService);
    const plan = bootstrapPlan();

    // Action
    const result = service.prepare(plan);

    // Assert
    await expect(result).rejects.toThrow(plan.alreadySetUp());
  });

  test("should refuse a wrong setup token", async () => {
    // Setup
    const { service } = arrange({ setupToken: "expected" });

    // Action
    const result = service.prepare(consolePlan({ setupToken: "wrong" }));

    // Assert
    await expect(result).rejects.toBeInstanceOf(PermissionDeniedError);
  });

  test("should refuse an address an account already holds, matched the way the plan says", async () => {
    // Setup
    const { service, userStore } = arrange();
    userStore.add({ username: "ada@example.com", email: "someone-else@example.com" });
    userStore.add({ username: "ops", email: "ops@example.com" });

    // Action
    const fromConsole = service.prepare(consolePlan());
    const fromBootstrap = service.prepare(bootstrapPlan());

    // Assert
    await expect(fromConsole).rejects.toThrow(consolePlan().duplicateAccount());
    await expect(fromBootstrap).rejects.toThrow(bootstrapPlan().duplicateAccount());
  });

  test("should refuse a breached password from the setup page", async () => {
    // Setup
    const { service, breachedPasswordClient } = arrange();
    breachedPasswordClient.breached.add("Breached-Password-7!");

    // Action
    const result = service.prepare(consolePlan({ password: "Breached-Password-7!" }));

    // Assert
    await expect(result).rejects.toThrow("known data breach");
  });

  test("should not check a bootstrap password for breaches", async () => {
    // Setup
    const { service, breachedPasswordClient } = arrange();
    breachedPasswordClient.breached.add("pw");

    // Action
    await service.prepare(bootstrapPlan());

    // Assert
    expect(breachedPasswordClient.checked).toEqual([]);
  });

  test("should refuse when the instance was set up during the breach lookup", async () => {
    // Setup
    const { service, instanceConfigService, breachedPasswordClient } = arrange();
    const plan = consolePlan();
    breachedPasswordClient.isBreached = async () => {
      await markSetUp(instanceConfigService);
      return false;
    };

    // Action
    const result = service.prepare(plan);

    // Assert
    await expect(result).rejects.toThrow(plan.alreadySetUp());
  });
});

describe("InstanceSetupService.within", () => {
  test("should create the first admin from the setup page without a key row", async () => {
    // Setup
    const { service, userStore } = arrange();
    const prepared = await service.prepare(consolePlan());

    // Action
    const admin = await service.within(tx).createFirstAdmin(prepared);

    // Assert
    expect(admin.toJSON()).toMatchObject({
      username: "ada@example.com",
      firstName: "Ada",
      superAdmin: true,
      isAccepted: true,
      hashedPassword: prepared.hashedPassword
    });
    expect(userStore.hasKeyRow(admin.id)).toBe(false);
  });

  test("should refuse to create an admin on an instance another setup already finished", async () => {
    // Setup
    const { service, instanceConfigService, userStore } = arrange();
    const prepared = await service.prepare(consolePlan());
    await markSetUp(instanceConfigService);

    // Action
    const result = service.within(tx).createFirstAdmin(prepared);

    // Assert
    await expect(result).rejects.toBeInstanceOf(StateConflictError);
    expect(await userStore.findByUsername("ada@example.com")).toBeNull();
  });

  test("should finish a setup page setup with no machine identity and sign-up closed when self-hosted", async () => {
    // Setup
    const { service, instanceConfigService, identityService, org } = arrange();

    // Action
    const adminIdentity = await service.within(tx).complete({ plan: consolePlan(), organizationId: org.id });

    // Assert
    expect(adminIdentity).toBeNull();
    expect(identityService.tokenAuths.size).toBe(0);
    expect(await instanceConfigService.getSettings()).toMatchObject({ initialized: true, allowSignUp: false });
  });

  test("should leave sign-up open on Infisical Cloud", async () => {
    // Setup
    const { service, instanceConfigService, org } = arrange({ isCloud: true });

    // Action
    await service.within(tx).complete({ plan: consolePlan(), organizationId: org.id });

    // Assert
    expect(await instanceConfigService.getSettings()).toMatchObject({ initialized: true, allowSignUp: true });
  });

  test("should give a bootstrap an org admin machine identity with a token that never expires", async () => {
    // Setup
    const { service, instanceConfigService, identityService, accessControl, userStore, org } = arrange();
    const prepared = await service.prepare(bootstrapPlan());

    // Action
    const admin = await service.within(tx).createFirstAdmin(prepared);
    const adminIdentity = await service.within(tx).complete({ plan: prepared.plan, organizationId: org.id });

    // Assert
    expect(userStore.hasKeyRow(admin.id)).toBe(true);
    expect(adminIdentity?.identity.toJSON()).toMatchObject({ name: "Instance Admin Identity", orgId: org.id });
    expect(typeof adminIdentity?.accessToken).toBe("string");
    expect(identityService.tokenAuths.get(adminIdentity!.identity.id)).toMatchObject({
      accessTokenTTL: 0,
      accessTokenMaxTTL: 0,
      accessTokenNumUsesLimit: 0,
      accessTokenPeriod: 0,
      accessTokenTrustedIps: [
        { type: "ipv4", prefix: 0, ipAddress: "0.0.0.0" },
        { type: "ipv6", prefix: 0, ipAddress: "::" }
      ]
    });
    const membership = await accessControl.membershipService.getMember(
      { scope: AccessScope.Organization, orgId: org.id },
      Actor.identity(adminIdentity!.identity.id)
    );
    expect(membership?.roles.map(({ role }) => role)).toEqual([OrgMembershipRole.Admin]);
    await instanceConfigService.refreshSharedCopy();
    expect(await instanceConfigService.isInstanceAdminIdentity(adminIdentity!.identity.id)).toBe(true);
  });
});

describe("InstanceSetupService.finish", () => {
  test("should count the seat, bind the license and sign the admin in after a setup page setup", async () => {
    // Setup
    const { service, usageMeteringService, bindInstanceLicense, org } = arrange();
    const prepared = await service.prepare(consolePlan());
    const admin = await service.within(tx).createFirstAdmin(prepared);

    // Action
    const tokens = await service.finish({ plan: prepared.plan, adminUserId: admin.id, organizationId: org.id, client });

    // Assert
    expect(typeof tokens?.access).toBe("string");
    expect(typeof tokens?.refresh).toBe("string");
    expect(usageMeteringService.seatSyncs).toEqual([org.id]);
    expect(usageMeteringService.emitted).toEqual([[org.id, Meter.PamIdentities]]);
    expect(bindInstanceLicense).toHaveBeenCalledTimes(1);
  });

  test("should not sign anyone in after a bootstrap", async () => {
    // Setup
    const { service, usageMeteringService, org } = arrange();
    const prepared = await service.prepare(bootstrapPlan());
    const admin = await service.within(tx).createFirstAdmin(prepared);

    // Action
    const tokens = await service.finish({ plan: prepared.plan, adminUserId: admin.id, organizationId: org.id, client });

    // Assert
    expect(tokens).toBeNull();
    expect(usageMeteringService.seatSyncs).toEqual([org.id]);
  });
});
