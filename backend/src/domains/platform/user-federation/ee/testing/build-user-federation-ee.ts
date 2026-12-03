import { createMongoAbility, MongoAbility } from "@casl/ability";

import { RuleViolationError } from "@app/domains/lib/errors";
import { FakeMailer } from "@app/domains/lib/mail/testing/fake-mailer";
import { InMemoryTransactionRunner } from "@app/domains/lib/transactions/testing/in-memory-transaction-runner";
import { ActorPermission } from "@app/domains/platform/access-control/ce/module";
import { KmsDataKey } from "@app/domains/platform/kms-core/ce/module";
import { FakeKmsCore } from "@app/domains/platform/kms-core/ce/testing/fake-kms-core";
import { orgAdminPermissions } from "@app/domains/platform/organizations/ce/module";
import { FakeOrganizationsService } from "@app/domains/platform/organizations/ce/testing/fake-organizations-service";

import { buildUserFederation } from "../../ce/testing/build-user-federation";
import { SsoConfigChange, TOidcClient, TUserFederationEeStores } from "../services/dependencies";
import { SsoConfigGuards } from "../services/helpers/sso-config-guards";
import { OidcService } from "../services/oidc/service";
import { SamlService } from "../services/saml/service";
import { SsoMethodService } from "../services/sso-methods/service";
import { InMemoryGithubOrgSyncConfigStore } from "./in-memory-github-org-sync-config-store";
import { InMemoryLdapConfigStore } from "./in-memory-ldap-config-store";
import { InMemoryLdapGroupMapStore } from "./in-memory-ldap-group-map-store";
import { InMemoryOidcConfigStore } from "./in-memory-oidc-config-store";
import { InMemorySamlConfigStore } from "./in-memory-saml-config-store";
import { InMemoryScimEventStore } from "./in-memory-scim-event-store";
import { InMemoryScimGroupLocks } from "./in-memory-scim-group-locks";
import { InMemoryScimTokenStore } from "./in-memory-scim-token-store";

export const SITE_URL = "https://app.example.com";

// Refuses the URLs a test lists, as the instance refuses internal addresses.
class FakeUrlPolicy implements Pick<TOidcClient, "assertUrlAllowed"> {
  refused = new Set<string>();

  checked: string[] = [];

  assertUrlAllowed = async (url: string) => {
    this.checked.push(url);
    if (this.refused.has(url)) throw new RuleViolationError({ message: "Local IPs not allowed as URL" });
  };
}

// The EE services over in-memory stores and the CE services they write the org's sign-in settings through. Every
// org gets SSO settings, a verified email domain and an admin's permissions unless a test changes them.
export const buildUserFederationEe = () => {
  const federation = buildUserFederation();
  const samlConfigStore = new InMemorySamlConfigStore();
  const oidcConfigStore = new InMemoryOidcConfigStore();
  const ldapConfigStore = new InMemoryLdapConfigStore();
  const ldapGroupMapStore = new InMemoryLdapGroupMapStore();
  const scimTokenStore = new InMemoryScimTokenStore();
  const scimEventStore = new InMemoryScimEventStore();
  const githubOrgSyncConfigStore = new InMemoryGithubOrgSyncConfigStore();
  const snapshotted = [
    samlConfigStore,
    oidcConfigStore,
    ldapConfigStore,
    ldapGroupMapStore,
    scimTokenStore,
    scimEventStore,
    githubOrgSyncConfigStore,
    federation.orgSsoSettingsStore
  ];
  const transactionRunner = new InMemoryTransactionRunner<TUserFederationEeStores>(
    {
      snapshot: () => snapshotted.map((store) => store.snapshot()),
      restore: (snapshot) => (snapshot as unknown[]).forEach((state, index) => snapshotted[index].restore(state))
    },
    (locks) => ({
      samlConfigStore,
      oidcConfigStore,
      ldapConfigStore,
      ldapGroupMapStore,
      scimTokenStore,
      scimEventStore,
      githubOrgSyncConfigStore,
      scimGroupLocks: new InMemoryScimGroupLocks(locks),
      locks
    })
  );

  const { orgPermissionService, licenseService } = federation;
  const setAbility = (ability: MongoAbility) => {
    orgPermissionService.getOrgPermission = async () =>
      ActorPermission.of({ rules: ability.rules, usesNewPrivilegeSystem: true }) as never;
  };
  setAbility(createMongoAbility<MongoAbility>(orgAdminPermissions));

  const kmsCore = new FakeKmsCore();
  const organizationsService = new FakeOrganizationsService();
  const unverifiedOrgs = new Set<string>();
  const verifiedEmailDomains = { hasVerifiedDomain: async (orgId: string) => !unverifiedOrgs.has(orgId) };
  // Its verify answers isConnected.
  const smtpHealth = new FakeMailer();
  const urlPolicy = new FakeUrlPolicy();
  const metrics: { provider: string; action: SsoConfigChange; orgId: string }[] = [];
  const ssoMethodService = new SsoMethodService(samlConfigStore, oidcConfigStore, ldapConfigStore);
  const guards = new SsoConfigGuards(
    organizationsService,
    federation.orgSsoSettingsStore,
    verifiedEmailDomains,
    ssoMethodService
  );
  const recorder = { recordConfigChange: (change: (typeof metrics)[number]) => metrics.push(change) };

  const encryptFor = async (orgId: string, value: string) => {
    const { encryptor } = await kmsCore.kmsDataKeyService.createCipherPairWithDataKey({
      type: KmsDataKey.Organization,
      orgId
    });
    return encryptor({ plainText: Buffer.from(value) }).cipherTextBlob;
  };

  return {
    ...federation,
    samlConfigStore,
    oidcConfigStore,
    ldapConfigStore,
    ldapGroupMapStore,
    scimTokenStore,
    scimEventStore,
    githubOrgSyncConfigStore,
    transactionRunner,
    kmsCore,
    organizationsService,
    unverifiedOrgs,
    smtpHealth,
    urlPolicy,
    metrics,
    setAbility,
    encryptFor,
    ssoMethodService,
    samlService: new SamlService(
      samlConfigStore,
      transactionRunner,
      orgPermissionService,
      licenseService,
      kmsCore.kmsDataKeyService,
      federation.orgSsoSettingsService,
      guards,
      recorder,
      SITE_URL
    ),
    oidcService: new OidcService(
      oidcConfigStore,
      transactionRunner,
      orgPermissionService,
      licenseService,
      kmsCore.kmsDataKeyService,
      federation.orgSsoSettingsService,
      guards,
      recorder,
      urlPolicy,
      smtpHealth
    )
  };
};
