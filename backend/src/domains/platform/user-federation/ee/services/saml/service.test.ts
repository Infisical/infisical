import { createMongoAbility, MongoAbility } from "@casl/ability";

import { TActorContext } from "@app/domains/lib/actor-context";
import { EntityNotFoundError, PermissionDeniedError, StateConflictError } from "@app/domains/lib/errors";
import { OrgPermissionSsoActions, OrgPermissionSubjects } from "@app/domains/platform/organizations/ce/module";
import { SsoEmailDomainError } from "@app/ee/services/email-domain/email-domain-types";
import { SamlProviders } from "@app/ee/services/saml-config/saml-config-types";
import { SsoProvider } from "@app/lib/types";

import { OidcConfig } from "../../models/oidc-config";
import { SamlConfig } from "../../models/saml-config";
import { buildUserFederationEe, SITE_URL } from "../../testing/build-user-federation-ee";
import { oidcSettings } from "../../testing/oidc-config-store-contract";
import { SsoConfigChange } from "../dependencies";

const ORG_ID = "org-id";

const actor = {
  principal: { type: "user", id: "actor-id" },
  org: { id: ORG_ID, rootOrgId: ORG_ID }
} as unknown as TActorContext;

const input = {
  authProvider: SamlProviders.OKTA_SAML,
  isActive: true,
  entryPoint: "https://idp.example.com/sso",
  issuer: "https://idp.example.com",
  idpCert: "-----BEGIN CERTIFICATE-----"
};

const setup = ({
  plan = { samlSSO: true, groups: true },
  org = {}
}: {
  plan?: Record<string, boolean>;
  org?: { authEnforced?: boolean; scimEnabled?: boolean; googleSsoAuthEnforced?: boolean };
} = {}) => {
  const federation = buildUserFederationEe();
  federation.orgSsoSettingsStore.addOrg(ORG_ID, org);
  federation.licenseService.setPlan(ORG_ID, plan);
  return federation;
};

// A config as an admin saved it, with the values encrypted under the org's data key.
const seedConfig = async (
  federation: ReturnType<typeof setup>,
  { isActive = true, lastUsed }: { isActive?: boolean; lastUsed?: Date } = {}
) => {
  const config = SamlConfig.create(
    {
      orgId: ORG_ID,
      authProvider: SamlProviders.OKTA_SAML,
      isActive,
      encryptedSamlEntryPoint: await federation.encryptFor(ORG_ID, input.entryPoint),
      encryptedSamlIssuer: await federation.encryptFor(ORG_ID, input.issuer),
      encryptedSamlCertificate: await federation.encryptFor(ORG_ID, input.idpCert)
    },
    { hasCertificate: true }
  );
  if (lastUsed) config.recordUse(lastUsed);
  return federation.samlConfigStore.insert(config);
};

const ability = (actions: OrgPermissionSsoActions[]) =>
  createMongoAbility<MongoAbility>([{ action: actions, subject: OrgPermissionSubjects.Sso }]);

describe("SamlService.getConfig", () => {
  test("returns the decrypted config with the values to enter in the identity provider", async () => {
    // Setup
    const federation = setup();
    const config = await seedConfig(federation);
    federation.setAbility(ability([OrgPermissionSsoActions.Read]));

    // Action
    const view = await federation.samlService.getConfig(actor);

    // Assert
    expect(view).toMatchObject({
      id: config.id,
      organization: ORG_ID,
      orgId: ORG_ID,
      authProvider: SamlProviders.OKTA_SAML,
      entryPoint: input.entryPoint,
      issuer: input.issuer,
      cert: input.idpCert,
      acsUrl: `${SITE_URL}/api/v1/sso/saml2/${config.id}`,
      spEntityId: SITE_URL
    });
  });

  test("answers not found before checking the permission", async () => {
    // Setup
    const federation = setup();
    federation.setAbility(ability([]));

    // Action
    const result = federation.samlService.getConfig(actor);

    // Assert
    await expect(result).rejects.toThrow(
      new EntityNotFoundError({ message: `SAML configuration for organization with ID '${ORG_ID}' not found` })
    );
  });

  test("refuses an actor who cannot read SSO settings", async () => {
    // Setup
    const federation = setup();
    await seedConfig(federation);
    federation.setAbility(ability([OrgPermissionSsoActions.Edit]));

    // Action
    const result = federation.samlService.getConfig(actor);

    // Assert
    await expect(result).rejects.toThrow(PermissionDeniedError);
  });
});

describe("SamlService.createConfig", () => {
  test("stores the config encrypted and returns it with the org's name", async () => {
    // Setup
    const federation = setup();

    // Action
    const created = await federation.samlService.createConfig({ actor, ...input });

    // Assert
    expect(created).toMatchObject({ orgId: ORG_ID, isActive: true, organizationName: `org ${ORG_ID}` });
    expect(created.encryptedSamlEntryPoint?.toString()).not.toBe(input.entryPoint);
    federation.setAbility(ability([OrgPermissionSsoActions.Read]));
    expect(await federation.samlService.getConfig(actor)).toMatchObject({ entryPoint: input.entryPoint });
    expect(federation.metrics).toEqual([{ provider: SsoProvider.Saml, action: SsoConfigChange.Create, orgId: ORG_ID }]);
  });

  test("refuses an org whose plan has no SAML SSO", async () => {
    // Setup
    const federation = setup({ plan: { samlSSO: false } });

    // Action
    const result = federation.samlService.createConfig({ actor, ...input });

    // Assert
    await expect(result).rejects.toThrow(
      "Failed to create SAML SSO configuration due to plan restriction. Upgrade plan to create SSO configuration."
    );
  });

  test("refuses an org without a verified email domain", async () => {
    // Setup
    const federation = setup();
    federation.unverifiedOrgs.add(ORG_ID);

    // Action
    const result = federation.samlService.createConfig({ actor, ...input });

    // Assert
    await expect(result).rejects.toMatchObject({ name: SsoEmailDomainError.NotVerified });
    await expect(result).rejects.toThrow(
      "Verify an email domain for this organization before adding an SSO configuration."
    );
  });

  test("refuses an active config while Google OAuth is enforced", async () => {
    // Setup
    const federation = setup({ org: { googleSsoAuthEnforced: true } });

    // Action
    const result = federation.samlService.createConfig({ actor, ...input });

    // Assert
    await expect(result).rejects.toThrow(
      "You cannot enable SAML SSO while Google OAuth is enforced. Disable Google OAuth enforcement to enable SAML SSO."
    );
  });

  test("refuses an active config while another SSO method is active", async () => {
    // Setup
    const federation = setup();
    await federation.oidcConfigStore.insert(OidcConfig.create({ orgId: ORG_ID, ...oidcSettings() }));

    // Action
    const result = federation.samlService.createConfig({ actor, ...input });

    // Assert
    await expect(result).rejects.toThrow(StateConflictError);
    await expect(result).rejects.toThrow(/OIDC SSO is active/);
  });

  test("refuses activating beside another active method before checking the group sync provider", async () => {
    // Setup
    const federation = setup();
    await federation.oidcConfigStore.insert(OidcConfig.create({ orgId: ORG_ID, ...oidcSettings() }));

    // Action
    const result = federation.samlService.createConfig({
      actor,
      ...input,
      authProvider: SamlProviders.OKTA_SAML,
      enableGroupSync: true
    });

    // Assert
    await expect(result).rejects.toThrow(/OIDC SSO is active/);
  });

  test("refuses group sync on a plan without groups", async () => {
    // Setup
    const federation = setup({ plan: { samlSSO: true, groups: false } });

    // Action
    const result = federation.samlService.createConfig({
      actor,
      ...input,
      authProvider: SamlProviders.GOOGLE_SAML,
      enableGroupSync: true
    });

    // Assert
    await expect(result).rejects.toThrow(
      "Failed to enable SAML group sync due to plan restriction. Upgrade plan to enable group sync."
    );
    expect(await federation.samlConfigStore.findByOrgId(ORG_ID)).toBeNull();
  });
});

describe("SamlService.updateConfig", () => {
  test("turns enforcement and SCIM off when the active config's connection changes", async () => {
    // Setup
    const federation = setup({ org: { authEnforced: true, scimEnabled: true } });
    await seedConfig(federation, { lastUsed: new Date("2026-01-01T00:00:00Z") });

    // Action
    const updated = await federation.samlService.updateConfig({ actor, entryPoint: "https://idp.example.com/new" });

    // Assert
    expect(updated).toMatchObject({ ssoEnforcementDisabled: true, lastUsed: null, organizationName: `org ${ORG_ID}` });
    const settings = await federation.orgSsoSettingsStore.findByOrgId(ORG_ID);
    expect(settings?.isSsoEnforced).toBe(false);
    expect(settings?.isScimEnabled).toBe(false);
  });

  test("leaves enforcement on when only the MFA settings change", async () => {
    // Setup
    const usedAt = new Date("2026-01-01T00:00:00Z");
    const federation = setup({ org: { authEnforced: true } });
    await seedConfig(federation, { lastUsed: usedAt });

    // Action
    const updated = await federation.samlService.updateConfig({
      actor,
      entryPoint: input.entryPoint,
      mfaSignalAttribute: "amr"
    });

    // Assert
    expect(updated).toMatchObject({ ssoEnforcementDisabled: false, lastUsed: usedAt, mfaSignalAttribute: "amr" });
    expect((await federation.orgSsoSettingsStore.findByOrgId(ORG_ID))?.isSsoEnforced).toBe(true);
  });

  test("answers not found for an org without a config", async () => {
    // Setup
    const federation = setup();

    // Action
    const result = federation.samlService.updateConfig({ actor, isActive: false });

    // Assert
    await expect(result).rejects.toThrow(
      new EntityNotFoundError({ message: `SAML configuration for organization with ID '${ORG_ID}' not found` })
    );
  });

  test("refuses activating while Google OAuth is enforced", async () => {
    // Setup
    const federation = setup({ org: { googleSsoAuthEnforced: true } });
    await seedConfig(federation, { isActive: false });

    // Action
    const result = federation.samlService.updateConfig({ actor, isActive: true });

    // Assert
    await expect(result).rejects.toThrow(
      "Cannot enable SAML SSO while Google OAuth is enforced. Disable Google OAuth enforcement to enable SAML SSO."
    );
  });

  test("refuses activating while another SSO method is active", async () => {
    // Setup
    const federation = setup();
    await seedConfig(federation, { isActive: false });
    await federation.oidcConfigStore.insert(OidcConfig.create({ orgId: ORG_ID, ...oidcSettings() }));

    // Action
    const result = federation.samlService.updateConfig({ actor, isActive: true });

    // Assert
    await expect(result).rejects.toThrow(/OIDC SSO is active/);
  });

  test("refuses an actor who cannot edit SSO settings", async () => {
    // Setup
    const federation = setup();
    await seedConfig(federation);
    federation.setAbility(ability([OrgPermissionSsoActions.Read]));

    // Action
    const result = federation.samlService.updateConfig({ actor, isActive: false });

    // Assert
    await expect(result).rejects.toThrow(PermissionDeniedError);
  });
});

describe("SamlService.deleteConfig", () => {
  test("turns enforcement off when the deleted config was active", async () => {
    // Setup
    const federation = setup({ org: { authEnforced: true, scimEnabled: true } });
    const config = await seedConfig(federation);

    // Action
    const deleted = await federation.samlService.deleteConfig(actor);

    // Assert
    expect(deleted).toMatchObject({ id: config.id, organizationName: `org ${ORG_ID}` });
    expect(await federation.samlConfigStore.findByOrgId(ORG_ID)).toBeNull();
    expect((await federation.orgSsoSettingsStore.findByOrgId(ORG_ID))?.isSsoEnforced).toBe(false);
    expect(federation.metrics).toEqual([{ provider: SsoProvider.Saml, action: SsoConfigChange.Delete, orgId: ORG_ID }]);
  });

  test("leaves another method's enforcement when the deleted config was inactive", async () => {
    // Setup
    const federation = setup({ org: { authEnforced: true } });
    await seedConfig(federation, { isActive: false });

    // Action
    await federation.samlService.deleteConfig(actor);

    // Assert
    expect((await federation.orgSsoSettingsStore.findByOrgId(ORG_ID))?.isSsoEnforced).toBe(true);
  });

  test("answers not found for an org without a config", async () => {
    // Setup
    const federation = setup();

    // Action
    const result = federation.samlService.deleteConfig(actor);

    // Assert
    await expect(result).rejects.toThrow(EntityNotFoundError);
  });

  test("refuses an actor who cannot delete SSO settings", async () => {
    // Setup
    const federation = setup();
    await seedConfig(federation);
    federation.setAbility(ability([OrgPermissionSsoActions.Edit]));

    // Action
    const result = federation.samlService.deleteConfig(actor);

    // Assert
    await expect(result).rejects.toThrow(PermissionDeniedError);
    expect(await federation.samlConfigStore.findByOrgId(ORG_ID)).not.toBeNull();
  });
});
