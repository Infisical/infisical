import { randomUUID } from "node:crypto";

import { createMongoAbility, MongoAbility } from "@casl/ability";

import { TActorContext } from "@app/domains/lib/actor-context";
import {
  AuthenticationRefusedError,
  EntityNotFoundError,
  ExternalSystemError,
  PermissionDeniedError,
  RuleViolationError
} from "@app/domains/lib/errors";
import { OrgPermissionSsoActions, OrgPermissionSubjects } from "@app/domains/platform/organizations/ce/module";
import { SsoEmailDomainError } from "@app/ee/services/email-domain/email-domain-types";
import { SsoProvider } from "@app/lib/types";

import { OidcConfig } from "../../models/oidc-config";
import { SamlConfig } from "../../models/saml-config";
import { SamlProviders } from "../../models/sso-config-fields";
import { buildUserFederationEe } from "../../testing/build-user-federation-ee";
import { oidcSettings } from "../../testing/oidc-config-store-contract";
import { SsoConfigChange } from "../dependencies";

const ORG_ID = "org-id";

const actor = {
  principal: { type: "user", id: "actor-id" },
  org: { id: ORG_ID, rootOrgId: ORG_ID }
} as unknown as TActorContext;

const input = {
  configurationType: "discoveryURL",
  discoveryURL: "https://idp.example.com/.well-known/openid-configuration",
  allowedEmailDomains: "example.com",
  clientId: "client-id",
  clientSecret: "client-secret",
  isActive: true,
  manageGroupMemberships: false,
  jwtSignatureAlgorithm: "RS256"
};

const setup = ({
  plan = { oidcSSO: true },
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

const seedConfig = async (
  federation: ReturnType<typeof setup>,
  {
    isActive = true,
    lastUsed,
    trustAssertedEmails = false
  }: { isActive?: boolean; lastUsed?: Date; trustAssertedEmails?: boolean } = {}
) => {
  const config = OidcConfig.create({
    orgId: ORG_ID,
    ...oidcSettings({ isActive, trustAssertedEmails }),
    encryptedOidcClientId: await federation.encryptFor(ORG_ID, input.clientId),
    encryptedOidcClientSecret: await federation.encryptFor(ORG_ID, input.clientSecret)
  });
  if (lastUsed) config.recordUse(lastUsed);
  return federation.oidcConfigStore.insert(config);
};

const ability = (actions: OrgPermissionSsoActions[]) =>
  createMongoAbility<MongoAbility>([{ action: actions, subject: OrgPermissionSubjects.Sso }]);

describe("OidcService.getConfig", () => {
  test("returns the config with the client credentials decrypted", async () => {
    // Setup
    const federation = setup();
    const config = await seedConfig(federation);
    federation.setAbility(ability([OrgPermissionSsoActions.Read]));

    // Action
    const view = await federation.oidcService.getConfig(actor);

    // Assert
    expect(view).toMatchObject({
      id: config.id,
      orgId: ORG_ID,
      discoveryURL: input.discoveryURL,
      clientId: input.clientId,
      clientSecret: input.clientSecret
    });
    expect(view).not.toHaveProperty("encryptedOidcClientSecret");
  });

  test("answers not found before checking the permission", async () => {
    // Setup
    const federation = setup();
    federation.setAbility(ability([]));

    // Action
    const result = federation.oidcService.getConfig(actor);

    // Assert
    await expect(result).rejects.toThrow(new EntityNotFoundError({ message: "Failed to find OIDC SSO data" }));
  });

  test("refuses an actor who cannot read SSO settings", async () => {
    // Setup
    const federation = setup();
    await seedConfig(federation);
    federation.setAbility(ability([OrgPermissionSsoActions.Edit]));

    // Action
    const result = federation.oidcService.getConfig(actor);

    // Assert
    await expect(result).rejects.toThrow(PermissionDeniedError);
  });
});

describe("OidcService.createConfig", () => {
  test("stores the config with the client credentials encrypted, after checking each endpoint", async () => {
    // Setup
    const federation = setup();

    // Action
    const created = await federation.oidcService.createConfig({ actor, ...input });

    // Assert
    expect(created).toMatchObject({ orgId: ORG_ID, isActive: true, organizationName: `org ${ORG_ID}` });
    expect(created.encryptedOidcClientSecret.toString()).not.toBe(input.clientSecret);
    expect(federation.urlPolicy.checked).toEqual([input.discoveryURL]);
    federation.setAbility(ability([OrgPermissionSsoActions.Read]));
    expect(await federation.oidcService.getConfig(actor)).toMatchObject({ clientSecret: input.clientSecret });
    expect(federation.metrics).toEqual([{ provider: SsoProvider.Oidc, action: SsoConfigChange.Create, orgId: ORG_ID }]);
  });

  test("answers not found for an org that does not exist", async () => {
    // Setup
    const federation = setup();
    federation.organizationsService.missing.add(ORG_ID);

    // Action
    const result = federation.oidcService.createConfig({ actor, ...input });

    // Assert
    await expect(result).rejects.toThrow(
      new EntityNotFoundError({ message: `Organization with ID '${ORG_ID}' not found` })
    );
  });

  test("refuses an org whose plan has no OIDC SSO", async () => {
    // Setup
    const federation = setup({ plan: { oidcSSO: false } });

    // Action
    const result = federation.oidcService.createConfig({ actor, ...input });

    // Assert
    await expect(result).rejects.toThrow(
      "Failed to create OIDC SSO configuration due to plan restriction. Upgrade plan to update SSO configuration."
    );
  });

  test("refuses an org without a verified email domain", async () => {
    // Setup
    const federation = setup();
    federation.unverifiedOrgs.add(ORG_ID);

    // Action
    const result = federation.oidcService.createConfig({ actor, ...input });

    // Assert
    await expect(result).rejects.toMatchObject({ name: SsoEmailDomainError.NotVerified });
  });

  test("refuses an active config while Google OAuth is enforced", async () => {
    // Setup
    const federation = setup({ org: { googleSsoAuthEnforced: true } });

    // Action
    const result = federation.oidcService.createConfig({ actor, ...input });

    // Assert
    await expect(result).rejects.toThrow(
      "You cannot enable OIDC SSO while Google OAuth is enforced. Disable Google OAuth enforcement to enable OIDC SSO."
    );
  });

  test("refuses an active config while another SSO method is active", async () => {
    // Setup
    const federation = setup();
    const blob = Buffer.from("encrypted");
    await federation.samlConfigStore.insert(
      SamlConfig.create(
        {
          orgId: ORG_ID,
          authProvider: SamlProviders.OKTA_SAML,
          isActive: true,
          encryptedSamlEntryPoint: blob,
          encryptedSamlIssuer: blob,
          encryptedSamlCertificate: blob
        },
        { hasCertificate: true }
      )
    );

    // Action
    const result = federation.oidcService.createConfig({ actor, ...input });

    // Assert
    await expect(result).rejects.toThrow(/SAML SSO is active/);
  });

  test("refuses an endpoint the instance will not connect to", async () => {
    // Setup
    const federation = setup();
    federation.urlPolicy.refused.add(input.discoveryURL);

    // Action
    const result = federation.oidcService.createConfig({ actor, ...input });

    // Assert
    await expect(result).rejects.toThrow(RuleViolationError);
    expect(await federation.oidcConfigStore.findByOrgId(ORG_ID)).toBeNull();
  });
});

describe("OidcService.updateConfig", () => {
  test("turns enforcement and SCIM off when the active config's client secret changes", async () => {
    // Setup
    const federation = setup({ org: { authEnforced: true, scimEnabled: true } });
    await seedConfig(federation, { lastUsed: new Date("2026-01-01T00:00:00Z") });

    // Action
    const updated = await federation.oidcService.updateConfig({ actor, clientSecret: "rotated" });

    // Assert
    expect(updated).toMatchObject({ ssoEnforcementDisabled: true, lastUsed: null });
    const settings = await federation.orgSsoSettingsStore.findByOrgId(ORG_ID);
    expect(settings?.isSsoEnforced).toBe(false);
    expect(settings?.isScimEnabled).toBe(false);
  });

  test("leaves enforcement on when the client credentials are resent unchanged", async () => {
    // Setup
    const usedAt = new Date("2026-01-01T00:00:00Z");
    const federation = setup({ org: { authEnforced: true } });
    await seedConfig(federation, { lastUsed: usedAt });

    // Action
    const updated = await federation.oidcService.updateConfig({
      actor,
      clientId: input.clientId,
      clientSecret: input.clientSecret,
      mfaClaimName: "acr"
    });

    // Assert
    expect(updated).toMatchObject({ ssoEnforcementDisabled: false, lastUsed: usedAt, mfaClaimName: "acr" });
    expect((await federation.orgSsoSettingsStore.findByOrgId(ORG_ID))?.isSsoEnforced).toBe(true);
  });

  test("leaves an active config editable while the instance's SMTP server fails", async () => {
    // Setup
    const federation = setup();
    await seedConfig(federation);
    federation.smtpHealth.isConnected = false;

    // Action
    const updated = await federation.oidcService.updateConfig({ actor, isActive: true, mfaClaimName: "acr" });

    // Assert
    expect(updated).toMatchObject({ isActive: true, mfaClaimName: "acr" });
  });

  test("keeps the last use and enforcement when only the email trust or the groups claim change", async () => {
    // Setup
    const usedAt = new Date("2026-01-01T00:00:00Z");
    const federation = setup({ org: { authEnforced: true } });
    await seedConfig(federation, { lastUsed: usedAt });

    // Action
    const updated = await federation.oidcService.updateConfig({
      actor,
      trustAssertedEmails: true,
      groupsClaimName: "memberof"
    });

    // Assert
    expect(updated).toMatchObject({
      ssoEnforcementDisabled: false,
      lastUsed: usedAt,
      trustAssertedEmails: true,
      groupsClaimName: "memberof"
    });
    expect((await federation.orgSsoSettingsStore.findByOrgId(ORG_ID))?.isSsoEnforced).toBe(true);
  });

  test("checks every endpoint it is given", async () => {
    // Setup
    const federation = setup();
    await seedConfig(federation);
    const endpoints = {
      jwksUri: "https://idp.example.com/jwks",
      tokenEndpoint: "https://idp.example.com/token",
      userinfoEndpoint: "https://idp.example.com/userinfo"
    };

    // Action
    await federation.oidcService.updateConfig({ actor, ...endpoints });

    // Assert
    expect(federation.urlPolicy.checked).toEqual(Object.values(endpoints));
  });

  test("answers not found for an org without a config", async () => {
    // Setup
    const federation = setup();

    // Action
    const result = federation.oidcService.updateConfig({ actor, isActive: false });

    // Assert
    await expect(result).rejects.toThrow(
      new EntityNotFoundError({ message: `OIDC configuration for organization with ID '${ORG_ID}' not found` })
    );
  });

  test("refuses an org whose plan has no OIDC SSO", async () => {
    // Setup
    const federation = setup({ plan: { oidcSSO: false } });
    await seedConfig(federation);

    // Action
    const result = federation.oidcService.updateConfig({ actor, isActive: false });

    // Assert
    await expect(result).rejects.toThrow(
      "Failed to update OIDC SSO configuration due to plan restriction. Upgrade plan to update SSO configuration."
    );
  });

  test("refuses an actor who cannot edit SSO settings", async () => {
    // Setup
    const federation = setup();
    await seedConfig(federation);
    federation.setAbility(ability([OrgPermissionSsoActions.Read]));

    // Action
    const result = federation.oidcService.updateConfig({ actor, isActive: false });

    // Assert
    await expect(result).rejects.toThrow(PermissionDeniedError);
  });
});

describe("OidcService.deleteConfig", () => {
  test("turns enforcement off when the deleted config was active", async () => {
    // Setup
    const federation = setup({ org: { authEnforced: true } });
    const config = await seedConfig(federation);

    // Action
    const deleted = await federation.oidcService.deleteConfig(actor);

    // Assert
    expect(deleted).toMatchObject({ id: config.id, organizationName: `org ${ORG_ID}` });
    expect(await federation.oidcConfigStore.findByOrgId(ORG_ID)).toBeNull();
    expect((await federation.orgSsoSettingsStore.findByOrgId(ORG_ID))?.isSsoEnforced).toBe(false);
  });

  test("leaves another method's enforcement when the deleted config was inactive", async () => {
    // Setup
    const federation = setup({ org: { authEnforced: true } });
    await seedConfig(federation, { isActive: false });

    // Action
    await federation.oidcService.deleteConfig(actor);

    // Assert
    expect((await federation.orgSsoSettingsStore.findByOrgId(ORG_ID))?.isSsoEnforced).toBe(true);
  });

  test("answers not found for an org without a config", async () => {
    // Setup
    const federation = setup();

    // Action
    const result = federation.oidcService.deleteConfig(actor);

    // Assert
    await expect(result).rejects.toThrow(
      new EntityNotFoundError({ message: `OIDC configuration for organization with ID '${ORG_ID}' not found` })
    );
  });

  test("refuses an actor who cannot delete SSO settings", async () => {
    // Setup
    const federation = setup();
    await seedConfig(federation);
    federation.setAbility(ability([OrgPermissionSsoActions.Edit]));

    // Action
    const result = federation.oidcService.deleteConfig(actor);

    // Assert
    await expect(result).rejects.toThrow(PermissionDeniedError);
  });
});

describe("OidcService.managesGroupMemberships", () => {
  const build = async (config?: { isActive: boolean; manageGroupMemberships: boolean }) => {
    const { oidcConfigStore, oidcService } = buildUserFederationEe();
    const orgId = randomUUID();
    if (config) await oidcConfigStore.insert(OidcConfig.create({ orgId, ...oidcSettings(config) }));
    return { service: oidcService, orgId };
  };

  test("should say so when the org's active config manages group memberships", async () => {
    // Setup
    const { service, orgId } = await build({ isActive: true, manageGroupMemberships: true });

    // Action
    const managed = await service.managesGroupMemberships(orgId);

    // Assert
    expect(managed).toBe(true);
  });

  test("should not when the config that would manage them is inactive", async () => {
    // Setup
    const { service, orgId } = await build({ isActive: false, manageGroupMemberships: true });

    // Action
    const managed = await service.managesGroupMemberships(orgId);

    // Assert
    expect(managed).toBe(false);
  });

  test("should not when the active config leaves memberships to Infisical, or the org has none", async () => {
    // Setup
    const withConfig = await build({ isActive: true, manageGroupMemberships: false });
    const withoutConfig = await build();

    // Action
    const managed = await Promise.all([
      withConfig.service.managesGroupMemberships(withConfig.orgId),
      withoutConfig.service.managesGroupMemberships(withoutConfig.orgId)
    ]);

    // Assert
    expect(managed).toEqual([false, false]);
  });
});

describe("OidcService.findEmailsRefusedByOidc", () => {
  test("should name the emails outside the active config's allowed domains", async () => {
    // Setup
    const { oidcConfigStore, oidcService } = buildUserFederationEe();
    const orgId = randomUUID();
    await oidcConfigStore.insert(OidcConfig.create({ orgId, ...oidcSettings({ allowedEmailDomains: "example.com" }) }));

    // Action
    const refused = await oidcService.findEmailsRefusedByOidc(orgId, ["ada@example.com", "bob@elsewhere.com"]);

    // Assert
    expect(refused).toEqual(["bob@elsewhere.com"]);
  });

  test("should refuse nothing without allowed domains, an active config or any config", async () => {
    // Setup
    const { oidcConfigStore, oidcService } = buildUserFederationEe();
    const [open, inactive, none] = [randomUUID(), randomUUID(), randomUUID()];
    await oidcConfigStore.insert(OidcConfig.create({ orgId: open, ...oidcSettings({ allowedEmailDomains: null }) }));
    await oidcConfigStore.insert(OidcConfig.create({ orgId: inactive, ...oidcSettings({ isActive: false }) }));

    // Action
    const refused = await Promise.all(
      [open, inactive, none].map((orgId) => oidcService.findEmailsRefusedByOidc(orgId, ["bob@elsewhere.com"]))
    );

    // Assert
    expect(refused).toEqual([[], [], []]);
  });
});

describe("OidcService.findSubjectTokenVerificationBlocker", () => {
  test("should name what to fix when the org has no OIDC config or it is off, and nothing when it is on", async () => {
    // Setup
    const missing = setup();
    const disabled = setup();
    await seedConfig(disabled, { isActive: false });
    const active = setup();
    await seedConfig(active);

    // Action
    const blockers = await Promise.all(
      [missing, disabled, active].map((federation) =>
        federation.oidcService.findSubjectTokenVerificationBlocker(ORG_ID)
      )
    );

    // Assert
    expect(blockers).toEqual([
      "Token exchange verifies user tokens against your organization's OIDC SSO issuer, and your organization has no OIDC SSO configuration. Set one up under Settings > SSO & Provisioning first.",
      "Token exchange verifies user tokens against your organization's OIDC SSO issuer, and your organization's OIDC SSO is disabled. Enable it under Settings > SSO & Provisioning first.",
      null
    ]);
  });
});

describe("OidcService.verifySubjectToken", () => {
  test("should verify the token against the org's active config and give its subject", async () => {
    // Setup
    const federation = setup();
    await seedConfig(federation);

    // Action
    const verified = await federation.oidcService.verifySubjectToken({
      orgId: ORG_ID,
      subjectToken: "subject-token",
      expectedAudience: "audience"
    });

    // Assert
    expect(verified.subject).toBe("subject-id");
    expect(federation.subjectTokens.verified).toEqual([
      { issuer: null, subjectToken: "subject-token", expectedAudience: "audience" }
    ]);
  });

  test("should fail as a dependency, without verifying, when the org's OIDC config is off", async () => {
    // Setup
    const federation = setup();
    await seedConfig(federation, { isActive: false });

    // Action
    const verification = federation.oidcService.verifySubjectToken({
      orgId: ORG_ID,
      subjectToken: "subject-token",
      expectedAudience: "audience"
    });

    // Assert
    await expect(verification).rejects.toBeInstanceOf(ExternalSystemError);
    await expect(verification).rejects.toThrow("your organization's OIDC SSO is disabled");
    expect(federation.subjectTokens.verified).toEqual([]);
  });

  test("should pass a refusal of the token through", async () => {
    // Setup
    const federation = setup();
    await seedConfig(federation);
    const refusal = new AuthenticationRefusedError({ message: "The subject token has expired." });
    federation.subjectTokens.refusal = refusal;

    // Action
    const verification = federation.oidcService.verifySubjectToken({
      orgId: ORG_ID,
      subjectToken: "subject-token",
      expectedAudience: "audience"
    });

    // Assert
    await expect(verification).rejects.toBe(refusal);
  });
});

describe("OidcService verification codes and SMTP", () => {
  const SMTP_REFUSAL =
    "Cannot enable OIDC while the instance can't send email: new members signing in through OIDC are sent a verification code. Fix the instance's SMTP settings, or turn on trusting the email addresses your identity provider sends.";
  const CLOUD_SMTP_REFUSAL =
    "Cannot enable OIDC when there are issues with the instance's SMTP configuration. Verify the instance's SMTP settings and try again.";
  const CLOUD_TRUST_REFUSAL =
    "Trusting the email addresses your identity provider sends isn't available on Infisical Cloud. Enforce SSO for your verified email domains to skip email verification instead.";

  test("refuses creating an active config that sends codes while SMTP fails, and stores nothing", async () => {
    // Setup
    const federation = setup();
    federation.smtpHealth.isConnected = false;

    // Action
    const result = federation.oidcService.createConfig({ actor, ...input });

    // Assert
    await expect(result).rejects.toThrow(new RuleViolationError({ message: SMTP_REFUSAL }));
    expect(await federation.oidcConfigStore.findByOrgId(ORG_ID)).toBeNull();
  });

  test("creates an inactive config, or one that trusts the IdP's emails, while SMTP fails", async () => {
    // Setup
    const inactive = setup();
    const trusting = setup();
    inactive.smtpHealth.isConnected = false;
    trusting.smtpHealth.isConnected = false;

    // Action
    const created = await Promise.all([
      inactive.oidcService.createConfig({ actor, ...input, isActive: false }),
      trusting.oidcService.createConfig({ actor, ...input, trustAssertedEmails: true })
    ]);

    // Assert
    expect(created[0]).toMatchObject({ isActive: false, trustAssertedEmails: false });
    expect(created[1]).toMatchObject({ isActive: true, trustAssertedEmails: true });
  });

  test("refuses activating a config that sends codes while SMTP fails, and leaves it inactive", async () => {
    // Setup
    const federation = setup();
    await seedConfig(federation, { isActive: false });
    federation.smtpHealth.isConnected = false;

    // Action
    const result = federation.oidcService.updateConfig({ actor, isActive: true });

    // Assert
    await expect(result).rejects.toThrow(new RuleViolationError({ message: SMTP_REFUSAL }));
    expect((await federation.oidcConfigStore.findByOrgId(ORG_ID))?.isActive).toBe(false);
  });

  test("activates a config that trusts the IdP's emails while SMTP fails", async () => {
    // Setup
    const federation = setup();
    await seedConfig(federation, { isActive: false });
    federation.smtpHealth.isConnected = false;

    // Action
    const updated = await federation.oidcService.updateConfig({ actor, isActive: true, trustAssertedEmails: true });

    // Assert
    expect(updated).toMatchObject({ isActive: true, trustAssertedEmails: true });
  });

  test("refuses turning the trust off on an active config while SMTP fails", async () => {
    // Setup
    const federation = setup();
    await seedConfig(federation, { trustAssertedEmails: true });
    federation.smtpHealth.isConnected = false;

    // Action
    const result = federation.oidcService.updateConfig({ actor, trustAssertedEmails: false });

    // Assert
    await expect(result).rejects.toThrow(new RuleViolationError({ message: SMTP_REFUSAL }));
    expect((await federation.oidcConfigStore.findByOrgId(ORG_ID))?.toJSON().trustAssertedEmails).toBe(true);
  });

  test("refuses trusting the IdP's emails on Infisical Cloud, on create and on update", async () => {
    // Setup
    const creating = setup();
    const updating = setup();
    creating.instanceEnv.isCloud = true;
    updating.instanceEnv.isCloud = true;
    await seedConfig(updating);

    // Action
    const results = [
      creating.oidcService.createConfig({ actor, ...input, trustAssertedEmails: true }),
      updating.oidcService.updateConfig({ actor, trustAssertedEmails: true })
    ];

    // Assert
    await expect(results[0]).rejects.toThrow(new RuleViolationError({ message: CLOUD_TRUST_REFUSAL }));
    await expect(results[1]).rejects.toThrow(new RuleViolationError({ message: CLOUD_TRUST_REFUSAL }));
    expect(await creating.oidcConfigStore.findByOrgId(ORG_ID)).toBeNull();
  });

  test("checks SMTP on Infisical Cloud even for a stored config that trusts the IdP's emails", async () => {
    // Setup
    const federation = setup();
    federation.instanceEnv.isCloud = true;
    await seedConfig(federation, { isActive: false, trustAssertedEmails: true });
    federation.smtpHealth.isConnected = false;

    // Action
    const result = federation.oidcService.updateConfig({ actor, isActive: true });

    // Assert
    await expect(result).rejects.toThrow(new RuleViolationError({ message: CLOUD_SMTP_REFUSAL }));
  });

  test("shows the trust, the groups claim and the extra scopes to an admin", async () => {
    // Setup
    const federation = setup();
    await federation.oidcService.createConfig({
      actor,
      ...input,
      trustAssertedEmails: true,
      groupsClaimName: "memberof",
      additionalScopes: ["groups"]
    });

    // Action
    const view = await federation.oidcService.getConfig(actor);

    // Assert
    expect(view).toMatchObject({
      trustAssertedEmails: true,
      groupsClaimName: "memberof",
      additionalScopes: ["groups"]
    });
  });
});
