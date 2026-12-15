import { createMongoAbility, MongoAbility } from "@casl/ability";

import { TActorContext } from "@app/domains/lib/actor-context";
import { ReadFrom } from "@app/domains/lib/data-access";
import {
  EntityNotFoundError,
  PermissionDeniedError,
  RuleViolationError,
  StateConflictError
} from "@app/domains/lib/errors";
import { ActorPermission } from "@app/domains/platform/access-control/ce/module";
import {
  orgAdminPermissions,
  OrgPermissionActions,
  OrgPermissionSsoActions,
  OrgPermissionSubjects
} from "@app/domains/platform/organizations/ce/module";
import { SsoMfaTrust } from "@app/domains/platform/user-accounts/ce/module";
import { SsoProvider } from "@app/lib/types";

import { buildUserFederation } from "../../testing/build-user-federation";

const ORG_ID = "org-id";

const actor = {
  principal: { type: "user", id: "actor-id" },
  org: { id: ORG_ID, rootOrgId: ORG_ID }
} as unknown as TActorContext;

const admin = createMongoAbility<MongoAbility>(orgAdminPermissions);
const ssoReader = createMongoAbility<MongoAbility>([
  { action: [OrgPermissionSsoActions.Read], subject: OrgPermissionSubjects.Sso }
]);
const scimReader = createMongoAbility<MongoAbility>([
  { action: [OrgPermissionActions.Read], subject: OrgPermissionSubjects.Scim }
]);

const setup = ({
  ability = admin,
  plan = { samlSSO: true, oidcSSO: true, enforceGoogleSSO: true, enforceMfa: true, scim: true },
  org = {}
}: {
  ability?: MongoAbility;
  plan?: Record<string, boolean>;
  org?: Parameters<ReturnType<typeof buildUserFederation>["orgSsoSettingsStore"]["addOrg"]>[1] | null;
} = {}) => {
  const federation = buildUserFederation();
  if (org) federation.orgSsoSettingsStore.addOrg(ORG_ID, org);
  federation.licenseService.setPlan(ORG_ID, plan);
  federation.orgPermissionService.getOrgPermission = async () =>
    ActorPermission.of({ rules: ability.rules, usesNewPrivilegeSystem: true }) as never;
  return federation;
};

const usedAt = new Date("2026-01-01T00:00:00Z");

describe("OrgSsoSettingsService.getSettings", () => {
  test("returns the org's sign-in settings", async () => {
    // Setup
    const { orgSsoSettingsService } = setup({
      ability: ssoReader,
      org: { authEnforced: true, bypassOrgAuthEnabled: true, ssoMfaTrust: SsoMfaTrust.Signal }
    });

    // Action
    const settings = await orgSsoSettingsService.getSettings(actor);

    // Assert
    expect(settings).toEqual({
      orgId: ORG_ID,
      authEnforced: true,
      googleSsoAuthEnforced: false,
      bypassOrgAuthEnabled: true,
      ssoMfaTrust: SsoMfaTrust.Signal,
      trustSsoEmails: false
    });
  });

  test("reports the IdP's emails as untrusted on Infisical Cloud whatever is stored", async () => {
    // Setup
    const { orgSsoSettingsService, instanceEnv } = setup({ ability: ssoReader, org: { trustSsoEmails: true } });
    instanceEnv.isCloud = true;

    // Action
    const settings = await orgSsoSettingsService.getSettings(actor);

    // Assert
    expect(settings.trustSsoEmails).toBe(false);
  });

  test("refuses an actor without sso:read", async () => {
    // Setup
    const { orgSsoSettingsService } = setup({ ability: scimReader });

    // Action
    const result = orgSsoSettingsService.getSettings(actor);

    // Assert
    await expect(result).rejects.toThrow(PermissionDeniedError);
  });

  test("reports an org that no longer exists", async () => {
    // Setup
    const { orgSsoSettingsService } = setup({ org: null });

    // Action
    const result = orgSsoSettingsService.getSettings(actor);

    // Assert
    await expect(result).rejects.toThrow(
      new EntityNotFoundError({ message: `Organization with ID '${ORG_ID}' not found` })
    );
  });
});

describe("OrgSsoSettingsService.updateSignInSettings", () => {
  test("enforces SSO once the active SAML config was signed in through", async () => {
    // Setup
    const { orgSsoSettingsService, orgSsoSettingsStore, activeMethods } = setup();
    activeMethods.set(ORG_ID, [{ method: SsoProvider.Saml, lastUsed: usedAt }]);

    // Action
    const settings = await orgSsoSettingsService.updateSignInSettings({
      actor,
      change: { authEnforced: true, bypassOrgAuthEnabled: true }
    });

    // Assert
    expect(settings).toMatchObject({ authEnforced: true, bypassOrgAuthEnabled: true });
    expect((await orgSsoSettingsStore.findByOrgId(ORG_ID))?.isSsoEnforced).toBe(true);
  });

  test("refuses to enforce SSO through a config nobody signed in with", async () => {
    // Setup
    const { orgSsoSettingsService, orgSsoSettingsStore, activeMethods } = setup();
    activeMethods.set(ORG_ID, [{ method: SsoProvider.Oidc, lastUsed: null }]);

    // Action
    const result = orgSsoSettingsService.updateSignInSettings({ actor, change: { authEnforced: true } });

    // Assert
    await expect(result).rejects.toThrow(
      "To apply the new OIDC auth enforcement, please log in via OIDC at least once. This step is required to enforce OIDC-based authentication."
    );
    expect((await orgSsoSettingsStore.findByOrgId(ORG_ID))?.isSsoEnforced).toBe(false);
  });

  test("refuses Google SSO enforcement while LDAP is active", async () => {
    // Setup
    const { orgSsoSettingsService, activeMethods } = setup({ org: { googleSsoAuthLastUsed: usedAt } });
    activeMethods.set(ORG_ID, [{ method: SsoProvider.Ldap, lastUsed: null }]);

    // Action
    const result = orgSsoSettingsService.updateSignInSettings({ actor, change: { googleSsoAuthEnforced: true } });

    // Assert
    await expect(result).rejects.toThrow(
      "Cannot enable Google OAuth enforcement while LDAP SSO is configured. Disable LDAP SSO to enforce Google OAuth."
    );
  });

  test.each([
    [
      { ssoMfaTrust: SsoMfaTrust.Signal },
      { enforceMfa: false },
      "Failed to update MFA for SSO logins due to plan restriction. Upgrade plan to trust identity provider MFA."
    ],
    [
      { authEnforced: true },
      { samlSSO: false, oidcSSO: false },
      "Failed to enforce SSO due to plan restriction. Upgrade plan to enforce SSO."
    ],
    [
      { googleSsoAuthEnforced: true },
      { enforceGoogleSSO: false },
      "Failed to enforce Google SSO due to plan restriction. Upgrade plan to enforce Google SSO."
    ]
  ])("refuses turning on %o without the plan", async (change, plan, message) => {
    // Setup
    const { orgSsoSettingsService } = setup({ plan });

    // Action
    const result = orgSsoSettingsService.updateSignInSettings({ actor, change });

    // Assert
    await expect(result).rejects.toThrow(new RuleViolationError({ message }));
  });

  test("lets an org whose plan has only LDAP enforce SSO", async () => {
    // Setup
    const { orgSsoSettingsService, activeMethods } = setup({ plan: { ldap: true } });
    activeMethods.set(ORG_ID, [{ method: SsoProvider.Ldap, lastUsed: usedAt }]);

    // Action
    const settings = await orgSsoSettingsService.updateSignInSettings({ actor, change: { authEnforced: true } });

    // Assert
    expect(settings).toMatchObject({ authEnforced: true });
  });

  test("lets a downgraded org turn its settings off", async () => {
    // Setup
    const { orgSsoSettingsService } = setup({
      plan: {},
      org: { authEnforced: true, ssoMfaTrust: SsoMfaTrust.Signal }
    });

    // Action
    const settings = await orgSsoSettingsService.updateSignInSettings({
      actor,
      change: { authEnforced: false, ssoMfaTrust: SsoMfaTrust.None }
    });

    // Assert
    expect(settings).toMatchObject({ authEnforced: false, ssoMfaTrust: SsoMfaTrust.None });
  });

  test("refuses an actor without sso:edit", async () => {
    // Setup
    const { orgSsoSettingsService } = setup({ ability: ssoReader });

    // Action
    const result = orgSsoSettingsService.updateSignInSettings({ actor, change: { bypassOrgAuthEnabled: true } });

    // Assert
    await expect(result).rejects.toThrow(PermissionDeniedError);
  });

  test("trusts the IdP's emails on a self-hosted instance", async () => {
    // Setup
    const { orgSsoSettingsService, orgSsoSettingsStore } = setup();

    // Action
    const settings = await orgSsoSettingsService.updateSignInSettings({ actor, change: { trustSsoEmails: true } });

    // Assert
    expect(settings.trustSsoEmails).toBe(true);
    expect((await orgSsoSettingsStore.findByOrgId(ORG_ID))?.toJSON().trustSsoEmails).toBe(true);
  });

  test("refuses trusting the IdP's emails on Infisical Cloud", async () => {
    // Setup
    const { orgSsoSettingsService, orgSsoSettingsStore, instanceEnv } = setup();
    instanceEnv.isCloud = true;

    // Action
    const result = orgSsoSettingsService.updateSignInSettings({ actor, change: { trustSsoEmails: true } });

    // Assert
    await expect(result).rejects.toThrow(
      new RuleViolationError({
        message:
          "Skip email verification isn't available on Infisical Cloud. Enforce SSO for your verified email domains instead, which also skips email verification."
      })
    );
    expect((await orgSsoSettingsStore.findByOrgId(ORG_ID))?.toJSON().trustSsoEmails).toBe(false);
  });

  test("refuses to stop trusting the IdP's emails while OIDC is active and the instance can't send email", async () => {
    // Setup
    const { orgSsoSettingsService, orgSsoSettingsStore, activeMethods, smtpHealth } = setup({
      org: { trustSsoEmails: true }
    });
    activeMethods.set(ORG_ID, [{ method: SsoProvider.Oidc, lastUsed: usedAt }]);
    smtpHealth.isConnected = false;

    // Action
    const result = orgSsoSettingsService.updateSignInSettings({ actor, change: { trustSsoEmails: false } });

    // Assert
    await expect(result).rejects.toThrow(
      new RuleViolationError({
        message:
          "Cannot turn off Skip email verification while the instance can't send email: new members signing in through OIDC would be sent a verification code. Fix the instance's SMTP settings and try again."
      })
    );
    expect((await orgSsoSettingsStore.findByOrgId(ORG_ID))?.toJSON().trustSsoEmails).toBe(true);
  });

  test.each([
    ["trust was just turned on", { trustReplicaLags: true, oidcReplicaLags: false }],
    ["OIDC was just activated", { trustReplicaLags: false, oidcReplicaLags: true }]
  ])(
    "still refuses to stop trusting while SMTP is down when the replica hasn't seen that %s",
    async (_case, { trustReplicaLags, oidcReplicaLags }) => {
      // Setup
      const { orgSsoSettingsService, orgSsoSettingsStore, activeMethods, replicaActiveMethods, smtpHealth } = setup({
        org: { trustSsoEmails: !trustReplicaLags }
      });
      if (trustReplicaLags) {
        orgSsoSettingsStore.lagReplica(ORG_ID);
        await orgSsoSettingsService.updateSignInSettings({ actor, change: { trustSsoEmails: true } });
      }
      activeMethods.set(ORG_ID, [{ method: SsoProvider.Oidc, lastUsed: usedAt }]);
      if (oidcReplicaLags) replicaActiveMethods.set(ORG_ID, []);
      smtpHealth.isConnected = false;

      // Action
      const result = orgSsoSettingsService.updateSignInSettings({ actor, change: { trustSsoEmails: false } });

      // Assert
      await expect(result).rejects.toThrow(RuleViolationError);
      expect(
        (await orgSsoSettingsStore.findByOrgId(ORG_ID, { readFrom: ReadFrom.Primary }))?.toJSON().trustSsoEmails
      ).toBe(true);
    }
  );

  test("refuses with a conflict when trust is turned on between its check and the save", async () => {
    // Setup
    const { orgSsoSettingsService, orgSsoSettingsStore, licenseService } = setup({ org: { trustSsoEmails: false } });
    const { getPlan } = licenseService;
    licenseService.getPlan = async (orgId: string) => {
      const concurrent = await orgSsoSettingsStore.findByOrgId(orgId, { readFrom: ReadFrom.Primary });
      if (concurrent) {
        concurrent.changeSignInSettings({ trustSsoEmails: true }, []);
        await orgSsoSettingsStore.saveSignInSettings(concurrent);
      }
      return getPlan(orgId);
    };

    // Action
    const result = orgSsoSettingsService.updateSignInSettings({ actor, change: { trustSsoEmails: false } });

    // Assert
    await expect(result).rejects.toThrow(StateConflictError);
    expect((await orgSsoSettingsStore.findByOrgId(ORG_ID))?.toJSON().trustSsoEmails).toBe(true);
  });

  test.each([
    ["OIDC is active and the instance can send email", SsoProvider.Oidc, true, true],
    ["only SAML is active, which never checks SMTP", SsoProvider.Saml, false, true],
    ["trust was already off", SsoProvider.Oidc, false, false]
  ])("turns trusting the IdP's emails off when %s", async (_case, method, smtpWorks, trusted) => {
    // Setup
    const { orgSsoSettingsService, activeMethods, smtpHealth } = setup({ org: { trustSsoEmails: trusted } });
    activeMethods.set(ORG_ID, [{ method, lastUsed: usedAt }]);
    smtpHealth.isConnected = smtpWorks;

    // Action
    const settings = await orgSsoSettingsService.updateSignInSettings({ actor, change: { trustSsoEmails: false } });

    // Assert
    expect(settings.trustSsoEmails).toBe(false);
  });

  test("keeps SCIM, which another writer owns, as it is", async () => {
    // Setup
    const { orgSsoSettingsService, orgSsoSettingsStore } = setup({ org: { scimEnabled: true } });

    // Action
    await orgSsoSettingsService.updateSignInSettings({ actor, change: { bypassOrgAuthEnabled: true } });

    // Assert
    expect((await orgSsoSettingsStore.findByOrgId(ORG_ID))?.isScimEnabled).toBe(true);
  });
});

describe("OrgSsoSettingsService.authorizeScimToggle", () => {
  test("allows turning SCIM on with an active OIDC config", async () => {
    // Setup
    const { orgSsoSettingsService, activeMethods } = setup();
    activeMethods.set(ORG_ID, [{ method: SsoProvider.Oidc, lastUsed: null }]);

    // Action
    const result = orgSsoSettingsService.authorizeScimToggle({ actor, orgId: ORG_ID, enabled: true });

    // Assert
    await expect(result).resolves.toBeUndefined();
  });

  test("refuses turning SCIM on with only LDAP active", async () => {
    // Setup
    const { orgSsoSettingsService, activeMethods } = setup();
    activeMethods.set(ORG_ID, [{ method: SsoProvider.Ldap, lastUsed: null }]);

    // Action
    const result = orgSsoSettingsService.authorizeScimToggle({ actor, orgId: ORG_ID, enabled: true });

    // Assert
    await expect(result).rejects.toThrow(
      new RuleViolationError({ message: "Cannot enable SCIM when neither SAML or OIDC is configured." })
    );
  });

  test("allows turning SCIM off with no SSO config", async () => {
    // Setup
    const { orgSsoSettingsService } = setup({ org: { scimEnabled: true } });

    // Action
    const result = orgSsoSettingsService.authorizeScimToggle({ actor, orgId: ORG_ID, enabled: false });

    // Assert
    await expect(result).resolves.toBeUndefined();
  });

  test("checks the plan before the permission", async () => {
    // Setup
    const { orgSsoSettingsService } = setup({ ability: ssoReader, plan: { scim: false } });

    // Action
    const result = orgSsoSettingsService.authorizeScimToggle({ actor, orgId: ORG_ID, enabled: false });

    // Assert
    await expect(result).rejects.toThrow(
      "Failed to enable/disable SCIM provisioning due to plan restriction. Upgrade plan to enable/disable SCIM provisioning."
    );
  });

  test("refuses an actor without scim:edit", async () => {
    // Setup
    const { orgSsoSettingsService } = setup({ ability: scimReader });

    // Action
    const result = orgSsoSettingsService.authorizeScimToggle({ actor, orgId: ORG_ID, enabled: false });

    // Assert
    await expect(result).rejects.toThrow(PermissionDeniedError);
  });
});

describe("OrgSsoSettingsService.recordGoogleSsoLogin", () => {
  test("should stamp the root org with the time of the Google SSO sign-in", async () => {
    // Setup
    const { orgSsoSettingsService, orgSsoSettingsStore } = setup();
    const before = new Date();

    // Action
    await orgSsoSettingsService.recordGoogleSsoLogin(ORG_ID);

    // Assert
    const lastUsed = (await orgSsoSettingsStore.findByOrgId(ORG_ID))?.toJSON().googleSsoAuthLastUsed;
    expect(lastUsed?.getTime()).toBeGreaterThanOrEqual(before.getTime());
  });

  test("should do nothing for an org that no longer exists", async () => {
    // Setup
    const { orgSsoSettingsService } = setup({ org: null });

    // Action
    const result = orgSsoSettingsService.recordGoogleSsoLogin(ORG_ID);

    // Assert
    await expect(result).resolves.toBeUndefined();
  });
});

describe("OrgSsoSettingsService.within(tx).disableEnforcement", () => {
  test("turns enforcement and SCIM off and says they were on", async () => {
    // Setup
    const { orgSsoSettingsService, orgSsoSettingsStore, transactionRunner } = setup({
      org: { authEnforced: true, scimEnabled: true, bypassOrgAuthEnabled: true }
    });

    // Action
    const wasOn = await transactionRunner.run(({ tx }) => orgSsoSettingsService.within(tx).disableEnforcement(ORG_ID));

    // Assert
    expect(wasOn).toBe(true);
    const settings = await orgSsoSettingsStore.findByOrgId(ORG_ID);
    expect(settings).toMatchObject({ isSsoEnforced: false, isScimEnabled: false, allowsAdminBypass: true });
  });

  test("says nothing was on when neither was", async () => {
    // Setup
    const { orgSsoSettingsService, transactionRunner } = setup();

    // Action
    const wasOn = await transactionRunner.run(({ tx }) => orgSsoSettingsService.within(tx).disableEnforcement(ORG_ID));

    // Assert
    expect(wasOn).toBe(false);
  });

  test("is undone with the caller's transaction", async () => {
    // Setup
    const { orgSsoSettingsService, orgSsoSettingsStore, transactionRunner } = setup({ org: { authEnforced: true } });

    // Action
    const result = transactionRunner.run(async ({ tx }) => {
      await orgSsoSettingsService.within(tx).disableEnforcement(ORG_ID);
      throw new Error("config write failed");
    });

    // Assert
    await expect(result).rejects.toThrow("config write failed");
    expect((await orgSsoSettingsStore.findByOrgId(ORG_ID))?.isSsoEnforced).toBe(true);
  });
});
