import { createMongoAbility, MongoAbility } from "@casl/ability";

import { TActorContext } from "@app/domains/lib/actor-context";
import {
  EntityNotFoundError,
  PermissionDeniedError,
  RuleViolationError,
  StateConflictError
} from "@app/domains/lib/errors";
import { PlanFeature } from "@app/domains/platform/license/ce/module";
import { OrgPermissionSsoActions, OrgPermissionSubjects } from "@app/domains/platform/organizations/ce/module";
import { SsoProvider } from "@app/lib/types";

import { OidcConfig } from "../../models/oidc-config";
import { SamlConfig } from "../../models/saml-config";
import { SamlProviders } from "../../models/sso-config-fields";
import { buildUserFederationEe } from "../../testing/build-user-federation-ee";
import { oidcSettings } from "../../testing/oidc-config-store-contract";
import { SsoConfigChange } from "../dependencies";
import { TSsoConfigProvider } from "./sso-config-lifecycle";

const ORG_ID = "org-id";

const actor = {
  principal: { type: "user", id: "actor-id" },
  org: { id: ORG_ID, rootOrgId: ORG_ID }
} as unknown as TActorContext;

const provider = (overrides: Partial<TSsoConfigProvider<SamlConfig>> = {}): TSsoConfigProvider<SamlConfig> => ({
  method: SsoProvider.Saml,
  planFeature: PlanFeature.SamlSso,
  planRestriction: { [SsoConfigChange.Create]: "plan refuses create", [SsoConfigChange.Update]: "plan refuses update" },
  permissions: {
    [SsoConfigChange.Create]: { action: OrgPermissionSsoActions.Create, subject: OrgPermissionSubjects.Sso },
    [SsoConfigChange.Update]: { action: OrgPermissionSsoActions.Edit, subject: OrgPermissionSubjects.Sso },
    [SsoConfigChange.Delete]: { action: OrgPermissionSsoActions.Delete, subject: OrgPermissionSubjects.Sso }
  },
  configNotFound: () => new EntityNotFoundError({ message: "config not found" }),
  orgNotFound: () => new EntityNotFoundError({ message: "org not found" }),
  store: (stores) => stores.samlConfigStore,
  ...overrides
});

const setup = ({ org }: { org?: { googleSsoAuthEnforced?: boolean } | null } = {}) => {
  const federation = buildUserFederationEe();
  if (org !== null) federation.orgSsoSettingsStore.addOrg(ORG_ID, org ?? {});
  federation.licenseService.setPlan(ORG_ID, { samlSSO: true });
  return federation;
};

const buildConfig = (isActive = true) =>
  SamlConfig.create(
    {
      orgId: ORG_ID,
      authProvider: SamlProviders.OKTA_SAML,
      isActive,
      encryptedSamlEntryPoint: Buffer.from("entry"),
      encryptedSamlIssuer: Buffer.from("issuer"),
      encryptedSamlCertificate: Buffer.from("cert")
    },
    { hasCertificate: true }
  );

describe("SsoConfigLifecycle authorization order", () => {
  test("checks the permission before looking the org up", async () => {
    // Setup
    const federation = setup({ org: null });
    federation.setAbility(createMongoAbility<MongoAbility>([]));

    // Action
    const result = federation.ssoConfigLifecycle.create(provider(), actor, {
      isActive: false,
      build: async () => buildConfig(false)
    });

    // Assert
    await expect(result).rejects.toBeInstanceOf(PermissionDeniedError);
  });

  test("looks the org up before the plan and the permission when the provider finds the org first", async () => {
    // Setup
    const federation = setup({ org: null });
    federation.setAbility(createMongoAbility<MongoAbility>([]));
    federation.licenseService.setPlan(ORG_ID, { samlSSO: false });

    // Action
    const result = federation.ssoConfigLifecycle.create(provider({ findsOrgFirst: true }), actor, {
      isActive: false,
      build: async () => buildConfig(false)
    });

    // Assert
    await expect(result).rejects.toThrow("org not found");
  });

  test("checks the plan before the permission when the provider finds the org first", async () => {
    // Setup
    const federation = setup();
    federation.setAbility(createMongoAbility<MongoAbility>([]));
    federation.licenseService.setPlan(ORG_ID, { samlSSO: false });

    // Action
    const result = federation.ssoConfigLifecycle.update(provider({ findsOrgFirst: true }), actor, {
      isActive: undefined,
      reconfigure: async () => ({ enforcementMustBeDisabled: false })
    });

    // Assert
    await expect(result).rejects.toThrow("plan refuses update");
  });
});

describe("SsoConfigLifecycle.create", () => {
  test("runs the provider's checks before the one-active-method check", async () => {
    // Setup
    const federation = setup();
    await federation.oidcConfigStore.insert(OidcConfig.create({ orgId: ORG_ID, ...oidcSettings({ isActive: true }) }));

    // Action
    const result = federation.ssoConfigLifecycle.create(provider(), actor, {
      isActive: true,
      assertBeforeActivation: () => {
        throw new RuleViolationError({ message: "provider refuses" });
      },
      build: async () => buildConfig()
    });

    // Assert
    await expect(result).rejects.toThrow("provider refuses");
  });

  test("builds the config only after the one-active-method check", async () => {
    // Setup
    const federation = setup();
    await federation.oidcConfigStore.insert(OidcConfig.create({ orgId: ORG_ID, ...oidcSettings({ isActive: true }) }));
    const build = vi.fn(async () => buildConfig());

    // Action
    const result = federation.ssoConfigLifecycle.create(provider(), actor, { isActive: true, build });

    // Assert
    await expect(result).rejects.toBeInstanceOf(StateConflictError);
    expect(build).not.toHaveBeenCalled();
    expect(await federation.samlConfigStore.findByOrgId(ORG_ID)).toBeNull();
  });
});

describe("SsoConfigLifecycle.update", () => {
  test("answers not found for a missing config before the Google SSO check by default", async () => {
    // Setup
    const federation = setup({ org: { googleSsoAuthEnforced: true } });

    // Action
    const result = federation.ssoConfigLifecycle.update(provider(), actor, {
      isActive: true,
      reconfigure: async () => ({ enforcementMustBeDisabled: false })
    });

    // Assert
    await expect(result).rejects.toThrow("config not found");
  });

  test("refuses activating under Google SSO before the config lookup when the provider says so", async () => {
    // Setup
    const federation = setup({ org: { googleSsoAuthEnforced: true } });

    // Action
    const result = federation.ssoConfigLifecycle.update(provider({ checksGoogleSsoBeforeConfigLookup: true }), actor, {
      isActive: true,
      reconfigure: async () => ({ enforcementMustBeDisabled: false })
    });

    // Assert
    await expect(result).rejects.toThrow(/while Google OAuth is enforced/);
  });

  test("writes nothing when the provider's reconfigure refuses", async () => {
    // Setup
    const federation = setup();
    await federation.samlConfigStore.insert(buildConfig(false));
    const saveConfiguration = vi.spyOn(federation.samlConfigStore, "saveConfiguration");

    // Action
    const result = federation.ssoConfigLifecycle.update(provider(), actor, {
      isActive: false,
      reconfigure: async () => {
        throw new RuleViolationError({ message: "provider refuses" });
      }
    });

    // Assert
    await expect(result).rejects.toThrow("provider refuses");
    expect(saveConfiguration).not.toHaveBeenCalled();
    expect(federation.metrics).toEqual([]);
  });
});

describe("SsoConfigLifecycle.delete", () => {
  test("hands the config and the org to the provider's check and keeps the config when it refuses", async () => {
    // Setup
    const federation = setup();
    const config = await federation.samlConfigStore.insert(buildConfig());
    const assertDeletable = vi.fn(async () => {
      throw new RuleViolationError({ message: "provider refuses" });
    });

    // Action
    const result = federation.ssoConfigLifecycle.delete(provider(), actor, assertDeletable);

    // Assert
    await expect(result).rejects.toThrow("provider refuses");
    expect(assertDeletable).toHaveBeenCalledWith(
      expect.objectContaining({ id: config.id }),
      expect.objectContaining({ name: `org ${ORG_ID}` })
    );
    expect(await federation.samlConfigStore.findByOrgId(ORG_ID)).not.toBeNull();
  });
});
