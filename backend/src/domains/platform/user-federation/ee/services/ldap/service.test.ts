import { createMongoAbility, MongoAbility } from "@casl/ability";

import { TActorContext } from "@app/domains/lib/actor-context";
import {
  EntityNotFoundError,
  PermissionDeniedError,
  RuleViolationError,
  StateConflictError
} from "@app/domains/lib/errors";
import {
  OrgPermissionActions,
  OrgPermissionSsoActions,
  OrgPermissionSubjects
} from "@app/domains/platform/organizations/ce/module";
import { SsoEmailDomainError } from "@app/ee/services/email-domain/email-domain-types";
import { SsoProvider } from "@app/lib/types";

import { LdapConfig } from "../../models/ldap-config";
import { LdapGroupMap } from "../../models/ldap-group-map";
import { OidcConfig } from "../../models/oidc-config";
import { buildUserFederationEe } from "../../testing/build-user-federation-ee";
import { oidcSettings } from "../../testing/oidc-config-store-contract";
import { SsoConfigChange } from "../dependencies";

const ORG_ID = "org-id";
const OTHER_ORG_ID = "other-org-id";

const actor = {
  principal: { type: "user", id: "actor-id" },
  org: { id: ORG_ID, rootOrgId: ORG_ID }
} as unknown as TActorContext;

const input = {
  isActive: true,
  url: "ldaps://ldap.example.com:636",
  bindDN: "cn=admin,dc=example,dc=com",
  bindPass: "bind-pass",
  uniqueUserAttribute: "uid",
  searchBase: "ou=people,dc=example,dc=com",
  searchFilter: "(uid={{username}})",
  groupSearchBase: "ou=groups,dc=example,dc=com",
  groupSearchFilter: "(member={{dn}})",
  caCert: "ca-cert",
  clientCertificate: "",
  clientKeyCertificate: ""
};

const setup = ({
  plan = { ldap: true },
  org = {}
}: {
  plan?: Record<string, boolean>;
  org?: { authEnforced?: boolean; googleSsoAuthEnforced?: boolean };
} = {}) => {
  const federation = buildUserFederationEe();
  federation.orgSsoSettingsStore.addOrg(ORG_ID, org);
  federation.licenseService.setPlan(ORG_ID, plan);
  return federation;
};

const seedConfig = async (
  federation: ReturnType<typeof setup>,
  {
    orgId = ORG_ID,
    isActive = true,
    groupSearchBase = input.groupSearchBase,
    clientKeyCertificate
  }: { orgId?: string; isActive?: boolean; groupSearchBase?: string; clientKeyCertificate?: string } = {}
) =>
  federation.ldapConfigStore.insert(
    LdapConfig.create({
      orgId,
      isActive,
      url: input.url,
      searchBase: input.searchBase,
      groupSearchBase,
      encryptedLdapBindDN: await federation.encryptFor(orgId, input.bindDN),
      encryptedLdapBindPass: await federation.encryptFor(orgId, input.bindPass),
      encryptedLdapCaCertificate: await federation.encryptFor(orgId, input.caCert),
      encryptedLdapClientCertificate: clientKeyCertificate ? await federation.encryptFor(orgId, "client-cert") : null,
      encryptedLdapClientKeyCertificate: clientKeyCertificate
        ? await federation.encryptFor(orgId, clientKeyCertificate)
        : null
    })
  );

const ability = (actions: OrgPermissionActions[]) =>
  createMongoAbility<MongoAbility>([{ action: actions, subject: OrgPermissionSubjects.Ldap }]);

const ldapEditOnly = () =>
  createMongoAbility<MongoAbility>([
    { action: [OrgPermissionActions.Edit, OrgPermissionActions.Delete], subject: OrgPermissionSubjects.Ldap }
  ]);

const ldapAndSsoEdit = () =>
  createMongoAbility<MongoAbility>([
    { action: [OrgPermissionActions.Edit, OrgPermissionActions.Delete], subject: OrgPermissionSubjects.Ldap },
    { action: OrgPermissionSsoActions.Edit, subject: OrgPermissionSubjects.Sso }
  ]);

const connection = {
  url: input.url,
  bindDN: input.bindDN,
  bindPass: input.bindPass,
  caCert: input.caCert,
  clientCertificate: "",
  clientKeyCertificate: ""
};

describe("LdapService.getConfig", () => {
  test("returns the config with the bind credentials decrypted and only whether a client key is set", async () => {
    // Setup
    const federation = setup();
    const config = await seedConfig(federation, { clientKeyCertificate: "client-key" });
    federation.setAbility(ability([OrgPermissionActions.Read]));

    // Action
    const view = await federation.ldapService.getConfig(actor);

    // Assert
    expect(view).toMatchObject({
      id: config.id,
      organization: ORG_ID,
      orgId: ORG_ID,
      bindDN: input.bindDN,
      bindPass: input.bindPass,
      caCert: input.caCert,
      clientCertificate: "client-cert",
      hasClientKeyCertificate: true
    });
    expect(view).not.toHaveProperty("clientKeyCertificate");
  });

  test("refuses an actor who cannot read LDAP settings before looking for the config", async () => {
    // Setup
    const federation = setup();
    federation.setAbility(ability([OrgPermissionActions.Edit]));

    // Action
    const result = federation.ldapService.getConfig(actor);

    // Assert
    await expect(result).rejects.toThrow(PermissionDeniedError);
  });

  test("answers not found when the org has no config", async () => {
    // Setup
    const federation = setup();

    // Action
    const result = federation.ldapService.getConfig(actor);

    // Assert
    await expect(result).rejects.toThrow(
      new EntityNotFoundError({ message: `Failed to find organization LDAP data in organization with ID '${ORG_ID}'` })
    );
  });
});

describe("LdapService.createConfig", () => {
  test("stores the config with the credentials encrypted once the service account binds", async () => {
    // Setup
    const federation = setup();

    // Action
    const created = await federation.ldapService.createConfig({ actor, ...input });

    // Assert
    expect(created).toMatchObject({ orgId: ORG_ID, isActive: true, organizationName: `org ${ORG_ID}` });
    expect(created.encryptedLdapBindPass?.toString()).not.toBe(input.bindPass);
    expect(created.encryptedLdapClientCertificate).toBeNull();
    expect(federation.urlPolicy.checked).toEqual([input.url]);
    expect(federation.ldapClient.connections).toEqual([expect.objectContaining(connection)]);
    expect((await federation.ldapService.getConfig(actor)).bindPass).toBe(input.bindPass);
    expect(federation.metrics).toEqual([{ provider: SsoProvider.Ldap, action: SsoConfigChange.Create, orgId: ORG_ID }]);
  });

  test("stores nothing when the service account does not bind", async () => {
    // Setup
    const federation = setup();
    federation.ldapClient.connects = false;

    // Action
    const result = federation.ldapService.createConfig({ actor, ...input });

    // Assert
    await expect(result).rejects.toThrow(
      new RuleViolationError({
        message: "Failed to establish connection to LDAP directory. Please verify that your credentials are correct."
      })
    );
    expect(await federation.ldapConfigStore.findByOrgId(ORG_ID)).toBeNull();
  });

  test("refuses an actor who cannot create LDAP settings", async () => {
    // Setup
    const federation = setup();
    federation.setAbility(ability([OrgPermissionActions.Read]));

    // Action
    const result = federation.ldapService.createConfig({ actor, ...input });

    // Assert
    await expect(result).rejects.toThrow(PermissionDeniedError);
  });

  test("refuses an org whose plan has no LDAP", async () => {
    // Setup
    const federation = setup({ plan: { ldap: false } });

    // Action
    const result = federation.ldapService.createConfig({ actor, ...input });

    // Assert
    await expect(result).rejects.toThrow(
      "Failed to create LDAP configuration due to plan restriction. Upgrade plan to create LDAP configuration."
    );
  });

  test("answers not found for an org that does not exist", async () => {
    // Setup
    const federation = setup();
    federation.organizationsService.missing.add(ORG_ID);

    // Action
    const result = federation.ldapService.createConfig({ actor, ...input });

    // Assert
    await expect(result).rejects.toThrow(
      new EntityNotFoundError({ message: `Could not find organization with ID "${ORG_ID}"` })
    );
  });

  test("refuses an org without a verified email domain", async () => {
    // Setup
    const federation = setup();
    federation.unverifiedOrgs.add(ORG_ID);

    // Action
    const result = federation.ldapService.createConfig({ actor, ...input });

    // Assert
    await expect(result).rejects.toMatchObject({ name: SsoEmailDomainError.NotVerified });
  });

  test("refuses an active config while Google OAuth is enforced", async () => {
    // Setup
    const federation = setup({ org: { googleSsoAuthEnforced: true } });

    // Action
    const result = federation.ldapService.createConfig({ actor, ...input });

    // Assert
    await expect(result).rejects.toThrow(
      "You cannot enable LDAP SSO while Google OAuth is enforced. Disable Google OAuth enforcement to enable LDAP SSO."
    );
  });

  test("refuses an active config while another SSO method is active", async () => {
    // Setup
    const federation = setup();
    const blob = Buffer.from("encrypted");
    await federation.oidcConfigStore.insert(
      OidcConfig.create({
        orgId: ORG_ID,
        ...oidcSettings({ isActive: true }),
        encryptedOidcClientId: blob,
        encryptedOidcClientSecret: blob
      })
    );

    // Action
    const result = federation.ldapService.createConfig({ actor, ...input });

    // Assert
    await expect(result).rejects.toThrow(/OIDC SSO is active/);
  });

  test("refuses a server URL the instance will not connect to without binding", async () => {
    // Setup
    const federation = setup();
    federation.urlPolicy.refused.add(input.url);

    // Action
    const result = federation.ldapService.createConfig({ actor, ...input });

    // Assert
    await expect(result).rejects.toThrow("Local IPs not allowed as URL");
    expect(federation.ldapClient.connections).toEqual([]);
  });

  test("refuses a client certificate without its key", async () => {
    // Setup
    const federation = setup();

    // Action
    const result = federation.ldapService.createConfig({ actor, ...input, clientCertificate: "client-cert" });

    // Assert
    await expect(result).rejects.toThrow(
      "clientCertificate and clientKeyCertificate must be provided together for mTLS."
    );
    expect(federation.ldapClient.connections).toEqual([]);
  });
});

describe("LdapService.updateConfig", () => {
  test("binds with the stored credentials merged with the patch and saves the change", async () => {
    // Setup
    const federation = setup();
    await seedConfig(federation);

    // Action
    const updated = await federation.ldapService.updateConfig({ actor, bindPass: "rotated", searchFilter: "(cn=*)" });

    // Assert
    expect(updated).toMatchObject({ searchFilter: "(cn=*)", organizationName: `org ${ORG_ID}` });
    expect(federation.ldapClient.connections).toEqual([
      expect.objectContaining({ ...connection, bindPass: "rotated" })
    ]);
    expect((await federation.ldapService.getConfig(actor)).bindPass).toBe("rotated");
    expect(federation.metrics).toEqual([{ provider: SsoProvider.Ldap, action: SsoConfigChange.Update, orgId: ORG_ID }]);
  });

  test("removes the client certificate and key when they are sent empty", async () => {
    // Setup
    const federation = setup();
    await seedConfig(federation, { clientKeyCertificate: "client-key" });

    // Action
    const updated = await federation.ldapService.updateConfig({
      actor,
      clientCertificate: "",
      clientKeyCertificate: ""
    });

    // Assert
    expect(updated.encryptedLdapClientCertificate).toBeNull();
    expect(updated.encryptedLdapClientKeyCertificate).toBeNull();
    expect((await federation.ldapService.getConfig(actor)).hasClientKeyCertificate).toBe(false);
  });

  test("keeps the stored config when the service account no longer binds", async () => {
    // Setup
    const federation = setup();
    await seedConfig(federation);
    federation.ldapClient.connects = false;

    // Action
    const result = federation.ldapService.updateConfig({ actor, bindPass: "wrong" });

    // Assert
    await expect(result).rejects.toThrow(
      "Failed to establish connection to LDAP directory. Please verify that your credentials are correct."
    );
    expect((await federation.ldapService.getConfig(actor)).bindPass).toBe(input.bindPass);
  });

  test("binds before it saves the change", async () => {
    // Setup
    const federation = setup();
    await seedConfig(federation);
    const storedAtBind: string[] = [];
    federation.ldapClient.testConnection = async () => {
      storedAtBind.push((await federation.ldapService.getConfig(actor)).searchFilter);
      return true;
    };

    // Action
    await federation.ldapService.updateConfig({ actor, searchFilter: "(cn=*)" });

    // Assert
    expect(storedAtBind).toEqual([""]);
    expect((await federation.ldapService.getConfig(actor)).searchFilter).toBe("(cn=*)");
  });

  test("refuses an org whose plan has no LDAP", async () => {
    // Setup
    const federation = setup({ plan: { ldap: false } });
    await seedConfig(federation);

    // Action
    const result = federation.ldapService.updateConfig({ actor, searchFilter: "(cn=*)" });

    // Assert
    await expect(result).rejects.toThrow(
      "Failed to update LDAP configuration due to plan restriction. Upgrade plan to update LDAP configuration."
    );
  });

  test("refuses an actor who cannot edit LDAP settings", async () => {
    // Setup
    const federation = setup();
    await seedConfig(federation);
    federation.setAbility(ability([OrgPermissionActions.Read]));

    // Action
    const result = federation.ldapService.updateConfig({ actor, searchFilter: "(cn=*)" });

    // Assert
    await expect(result).rejects.toThrow(PermissionDeniedError);
  });

  test("answers not found when the org has no config", async () => {
    // Setup
    const federation = setup();

    // Action
    const result = federation.ldapService.updateConfig({ actor, searchFilter: "(cn=*)" });

    // Assert
    await expect(result).rejects.toThrow(
      new EntityNotFoundError({ message: `LDAP configuration for organization with ID '${ORG_ID}' not found` })
    );
  });

  test("refuses activating the config while Google OAuth is enforced", async () => {
    // Setup
    const federation = setup({ org: { googleSsoAuthEnforced: true } });
    await seedConfig(federation, { isActive: false });

    // Action
    const result = federation.ldapService.updateConfig({ actor, isActive: true });

    // Assert
    await expect(result).rejects.toThrow(/while Google OAuth is enforced/);
  });

  test("refuses activating the config while another SSO method is active", async () => {
    // Setup
    const federation = setup();
    await seedConfig(federation, { isActive: false });
    const blob = Buffer.from("encrypted");
    await federation.oidcConfigStore.insert(
      OidcConfig.create({
        orgId: ORG_ID,
        ...oidcSettings({ isActive: true }),
        encryptedOidcClientId: blob,
        encryptedOidcClientSecret: blob
      })
    );

    // Action
    const result = federation.ldapService.updateConfig({ actor, isActive: true });

    // Assert
    await expect(result).rejects.toThrow(/OIDC SSO is active/);
  });

  test("clears the last use and turns enforcement off when the active config's connection changes", async () => {
    // Setup
    const federation = setup({ org: { authEnforced: true } });
    const config = await seedConfig(federation);
    config.recordUse(new Date("2026-01-01T00:00:00Z"));
    await federation.ldapConfigStore.saveLastUsed(config);

    // Action
    const updated = await federation.ldapService.updateConfig({ actor, url: "ldaps://other.example.com:636" });

    // Assert
    expect(updated).toMatchObject({ ssoEnforcementDisabled: true, lastUsed: null });
    expect((await federation.orgSsoSettingsStore.findByOrgId(ORG_ID))?.isSsoEnforced).toBe(false);
  });

  test("turns enforcement off when the bind password changes", async () => {
    // Setup
    const federation = setup({ org: { authEnforced: true } });
    await seedConfig(federation);

    // Action
    const updated = await federation.ldapService.updateConfig({ actor, bindPass: "rotated" });

    // Assert
    expect(updated).toMatchObject({ ssoEnforcementDisabled: true });
    expect((await federation.orgSsoSettingsStore.findByOrgId(ORG_ID))?.isSsoEnforced).toBe(false);
  });

  test("leaves enforcement and the last use when the credentials are resent unchanged", async () => {
    // Setup
    const federation = setup({ org: { authEnforced: true } });
    const config = await seedConfig(federation);
    const usedAt = new Date("2026-01-01T00:00:00Z");
    config.recordUse(usedAt);
    await federation.ldapConfigStore.saveLastUsed(config);

    // Action
    const updated = await federation.ldapService.updateConfig({
      actor,
      url: input.url,
      bindDN: input.bindDN,
      bindPass: input.bindPass,
      caCert: input.caCert,
      groupSearchBase: "ou=teams,dc=example,dc=com"
    });

    // Assert
    expect(updated).toMatchObject({ ssoEnforcementDisabled: false, lastUsed: usedAt });
    expect((await federation.orgSsoSettingsStore.findByOrgId(ORG_ID))?.isSsoEnforced).toBe(true);
  });

  test("leaves enforcement on when the client certificate and key are resent unchanged", async () => {
    // Setup
    const federation = setup({ org: { authEnforced: true } });
    await seedConfig(federation, { clientKeyCertificate: "client-key" });

    // Action
    const updated = await federation.ldapService.updateConfig({
      actor,
      clientCertificate: "client-cert",
      clientKeyCertificate: "client-key"
    });

    // Assert
    expect(updated).toMatchObject({ ssoEnforcementDisabled: false });
    expect((await federation.orgSsoSettingsStore.findByOrgId(ORG_ID))?.isSsoEnforced).toBe(true);
  });

  test("requires SSO edit to change the connection of an org that enforces SSO", async () => {
    // Setup
    const federation = setup({ org: { authEnforced: true } });
    await seedConfig(federation);
    federation.setAbility(ldapEditOnly());

    // Action
    const result = federation.ldapService.updateConfig({ actor, url: "ldaps://other.example.com:636" });

    // Assert
    await expect(result).rejects.toThrow(PermissionDeniedError);
    expect(federation.ldapClient.connections).toEqual([]);
    expect((await federation.orgSsoSettingsStore.findByOrgId(ORG_ID))?.isSsoEnforced).toBe(true);
  });

  test("changes the connection of an org that enforces SSO for an actor with SSO edit", async () => {
    // Setup
    const federation = setup({ org: { authEnforced: true } });
    await seedConfig(federation);
    federation.setAbility(ldapAndSsoEdit());

    // Action
    const updated = await federation.ldapService.updateConfig({ actor, url: "ldaps://other.example.com:636" });

    // Assert
    expect(updated).toMatchObject({ ssoEnforcementDisabled: true });
  });

  test("changes the connection without SSO edit when the org does not enforce SSO", async () => {
    // Setup
    const federation = setup();
    await seedConfig(federation);
    federation.setAbility(ldapEditOnly());

    // Action
    const updated = await federation.ldapService.updateConfig({ actor, url: "ldaps://other.example.com:636" });

    // Assert
    expect(updated).toMatchObject({ ssoEnforcementDisabled: false, lastUsed: null });
  });

  test("leaves enforcement on when the connection fails to bind", async () => {
    // Setup
    const federation = setup({ org: { authEnforced: true } });
    await seedConfig(federation);
    federation.ldapClient.connects = false;

    // Action
    const result = federation.ldapService.updateConfig({ actor, url: "ldaps://other.example.com:636" });

    // Assert
    await expect(result).rejects.toThrow(RuleViolationError);
    expect((await federation.orgSsoSettingsStore.findByOrgId(ORG_ID))?.isSsoEnforced).toBe(true);
  });

  test("refuses a new server URL the instance will not connect to", async () => {
    // Setup
    const federation = setup();
    await seedConfig(federation);
    federation.urlPolicy.refused.add("ldap://10.0.0.1:389");

    // Action
    const result = federation.ldapService.updateConfig({ actor, url: "ldap://10.0.0.1:389" });

    // Assert
    await expect(result).rejects.toThrow("Local IPs not allowed as URL");
    expect(federation.ldapClient.connections).toEqual([]);
  });
});

describe("LdapService.deleteConfig", () => {
  test("deletes the org's config", async () => {
    // Setup
    const federation = setup();
    const config = await seedConfig(federation);

    // Action
    const deleted = await federation.ldapService.deleteConfig(actor);

    // Assert
    expect(deleted).toMatchObject({ id: config.id, organizationName: `org ${ORG_ID}` });
    expect(await federation.ldapConfigStore.findByOrgId(ORG_ID)).toBeNull();
    expect(federation.metrics).toEqual([{ provider: SsoProvider.Ldap, action: SsoConfigChange.Delete, orgId: ORG_ID }]);
  });

  test("turns enforcement off when the deleted config was active", async () => {
    // Setup
    const federation = setup({ org: { authEnforced: true } });
    await seedConfig(federation);

    // Action
    await federation.ldapService.deleteConfig(actor);

    // Assert
    expect((await federation.orgSsoSettingsStore.findByOrgId(ORG_ID))?.isSsoEnforced).toBe(false);
  });

  test("leaves another method's enforcement when the deleted config was inactive", async () => {
    // Setup
    const federation = setup({ org: { authEnforced: true } });
    await seedConfig(federation, { isActive: false });
    federation.setAbility(ldapEditOnly());

    // Action
    await federation.ldapService.deleteConfig(actor);

    // Assert
    expect((await federation.orgSsoSettingsStore.findByOrgId(ORG_ID))?.isSsoEnforced).toBe(true);
  });

  test("requires SSO edit to delete the active config of an org that enforces SSO", async () => {
    // Setup
    const federation = setup({ org: { authEnforced: true } });
    await seedConfig(federation);
    federation.setAbility(ldapEditOnly());

    // Action
    const result = federation.ldapService.deleteConfig(actor);

    // Assert
    await expect(result).rejects.toThrow(PermissionDeniedError);
    expect(await federation.ldapConfigStore.findByOrgId(ORG_ID)).not.toBeNull();
  });

  test("answers not found when the org has no config", async () => {
    // Setup
    const federation = setup();

    // Action
    const result = federation.ldapService.deleteConfig(actor);

    // Assert
    await expect(result).rejects.toThrow(
      new EntityNotFoundError({ message: `LDAP configuration for organization with ID '${ORG_ID}' not found` })
    );
  });

  test("refuses an actor who cannot delete LDAP settings", async () => {
    // Setup
    const federation = setup();
    await seedConfig(federation);
    federation.setAbility(ability([OrgPermissionActions.Edit]));

    // Action
    const result = federation.ldapService.deleteConfig(actor);

    // Assert
    await expect(result).rejects.toThrow(PermissionDeniedError);
    expect(await federation.ldapConfigStore.findByOrgId(ORG_ID)).not.toBeNull();
  });
});

describe("LdapService.listGroupMaps", () => {
  test("lists the config's maps with their groups", async () => {
    // Setup
    const federation = setup();
    const config = await seedConfig(federation);
    federation.orgGroups.push({ id: "group-id", orgId: ORG_ID, name: "Engineers", slug: "engineers" });
    const map = await federation.ldapGroupMapStore.insert(
      LdapGroupMap.create({ ldapConfigId: config.id, ldapGroupCN: "engineers", groupId: "group-id" })
    );

    // Action
    const maps = await federation.ldapService.listGroupMaps({ actor, ldapConfigId: config.id });

    // Assert
    expect(maps).toEqual([
      {
        id: map?.id,
        ldapConfigId: config.id,
        ldapGroupCN: "engineers",
        group: { id: "group-id", name: "Engineers", slug: "engineers" }
      }
    ]);
  });

  test("leaves out a map whose group is gone", async () => {
    // Setup
    const federation = setup();
    const config = await seedConfig(federation);
    federation.orgGroups.push({ id: "group-id", orgId: ORG_ID, name: "Engineers", slug: "engineers" });
    await federation.ldapGroupMapStore.insert(
      LdapGroupMap.create({ ldapConfigId: config.id, ldapGroupCN: "engineers", groupId: "group-id" })
    );
    await federation.ldapGroupMapStore.insert(
      LdapGroupMap.create({ ldapConfigId: config.id, ldapGroupCN: "admins", groupId: "deleted-group-id" })
    );

    // Action
    const maps = await federation.ldapService.listGroupMaps({ actor, ldapConfigId: config.id });

    // Assert
    expect(maps.map(({ ldapGroupCN }) => ldapGroupCN)).toEqual(["engineers"]);
  });

  test("answers not found for another org's config", async () => {
    // Setup
    const federation = setup();
    const config = await seedConfig(federation, { orgId: OTHER_ORG_ID });

    // Action
    const result = federation.ldapService.listGroupMaps({ actor, ldapConfigId: config.id });

    // Assert
    await expect(result).rejects.toThrow(
      new EntityNotFoundError({
        message: `Failed to find organization LDAP data with ID '${config.id}' in organization with ID ${ORG_ID}`
      })
    );
  });
});

describe("LdapService.createGroupMap", () => {
  const seedGroupMapping = async (federation: ReturnType<typeof setup>) => {
    const config = await seedConfig(federation);
    federation.orgGroups.push({ id: "group-id", orgId: ORG_ID, slug: "engineers", name: "Engineers" });
    federation.ldapClient.groups.push({ dn: "cn=Engineers,ou=groups,dc=example,dc=com", cn: "Engineers" });
    return config;
  };

  test("maps the directory's spelling of the CN to the org's group", async () => {
    // Setup
    const federation = setup();
    const config = await seedGroupMapping(federation);

    // Action
    const map = await federation.ldapService.createGroupMap({
      actor,
      ldapConfigId: config.id,
      ldapGroupCN: "engineers",
      groupSlug: "engineers"
    });

    // Assert
    expect(map).toMatchObject({
      ldapConfigId: config.id,
      ldapGroupCN: "Engineers",
      groupId: "group-id",
      groupSlug: "engineers",
      organizationName: `org ${ORG_ID}`
    });
    expect(federation.ldapClient.searches).toEqual([{ filter: "(cn=engineers)", base: input.groupSearchBase }]);
    expect(federation.ldapClient.connections).toEqual([]);
  });

  test("refuses mapping a CN to a group it is already mapped to", async () => {
    // Setup
    const federation = setup();
    const config = await seedGroupMapping(federation);
    const request = { actor, ldapConfigId: config.id, ldapGroupCN: "Engineers", groupSlug: "engineers" };
    await federation.ldapService.createGroupMap(request);

    // Action
    const result = federation.ldapService.createGroupMap(request);

    // Assert
    await expect(result).rejects.toThrow(
      new StateConflictError({ message: "LDAP group 'Engineers' is already mapped to group 'engineers'." })
    );
  });

  test("answers not found for a CN the directory does not have", async () => {
    // Setup
    const federation = setup();
    const config = await seedGroupMapping(federation);
    federation.ldapClient.groups = [];

    // Action
    const result = federation.ldapService.createGroupMap({
      actor,
      ldapConfigId: config.id,
      ldapGroupCN: "Engineers",
      groupSlug: "engineers"
    });

    // Assert
    await expect(result).rejects.toThrow(new EntityNotFoundError({ message: "Failed to find LDAP Group CN" }));
  });

  test("answers not found for a group the org links from its root rather than owns", async () => {
    // Setup
    const federation = setup();
    const config = await seedGroupMapping(federation);
    federation.orgGroups.push({ id: "root-group-id", orgId: OTHER_ORG_ID, slug: "admins", name: "Admins" });

    // Action
    const result = federation.ldapService.createGroupMap({
      actor,
      ldapConfigId: config.id,
      ldapGroupCN: "Engineers",
      groupSlug: "admins"
    });

    // Assert
    await expect(result).rejects.toThrow(
      new EntityNotFoundError({
        message: `Failed to find group with slug 'admins' in organization with ID '${ORG_ID}'`
      })
    );
  });

  test("refuses a config with no group search base", async () => {
    // Setup
    const federation = setup();
    const config = await seedConfig(federation, { groupSearchBase: "" });

    // Action
    const result = federation.ldapService.createGroupMap({
      actor,
      ldapConfigId: config.id,
      ldapGroupCN: "Engineers",
      groupSlug: "engineers"
    });

    // Assert
    await expect(result).rejects.toThrow(
      "Configure a group search base in your LDAP configuration in order to proceed."
    );
  });

  test("answers not found for another org's config", async () => {
    // Setup
    const federation = setup();
    const config = await seedConfig(federation, { orgId: OTHER_ORG_ID });

    // Action
    const result = federation.ldapService.createGroupMap({
      actor,
      ldapConfigId: config.id,
      ldapGroupCN: "Engineers",
      groupSlug: "engineers"
    });

    // Assert
    await expect(result).rejects.toThrow(
      new EntityNotFoundError({ message: `Failed to find organization LDAP data in organization with ID '${ORG_ID}'` })
    );
  });

  test("refuses an org whose plan has no LDAP", async () => {
    // Setup
    const federation = setup({ plan: { ldap: false } });
    const config = await seedGroupMapping(federation);

    // Action
    const result = federation.ldapService.createGroupMap({
      actor,
      ldapConfigId: config.id,
      ldapGroupCN: "Engineers",
      groupSlug: "engineers"
    });

    // Assert
    await expect(result).rejects.toThrow(
      "Failed to create LDAP group map due to plan restriction. Upgrade plan to create LDAP group map."
    );
  });

  describe("group mappings per config cap", () => {
    const seedExistingMap = (federation: ReturnType<typeof setup>, ldapConfigId: string) =>
      federation.ldapGroupMapStore.insert(
        LdapGroupMap.create({ ldapConfigId, ldapGroupCN: "Admins", groupId: "other-group-id" })
      );
    const request = (ldapConfigId: string) => ({
      actor,
      ldapConfigId,
      ldapGroupCN: "Engineers",
      groupSlug: "engineers"
    });

    test("refuses a mapping past the plan's cap", async () => {
      // Setup
      const federation = setup();
      federation.licenseService.setPlan(ORG_ID, { ldap: true, platformLdapGroupMapsPerConfigLimit: 1 });
      const config = await seedGroupMapping(federation);
      await seedExistingMap(federation, config.id);

      // Action
      const result = federation.ldapService.createGroupMap(request(config.id));

      // Assert
      await expect(result).rejects.toMatchObject({
        name: "ResourceLimitExceeded",
        message:
          "This LDAP configuration already has the maximum of 1 group mappings. Delete group mappings you no longer use before creating another."
      });
      expect(await federation.ldapGroupMapStore.listByConfigId(config.id)).toHaveLength(1);
    });

    test("allows a mapping up to the plan's cap", async () => {
      // Setup
      const federation = setup();
      federation.licenseService.setPlan(ORG_ID, { ldap: true, platformLdapGroupMapsPerConfigLimit: 2 });
      const config = await seedGroupMapping(federation);
      await seedExistingMap(federation, config.id);

      // Action
      await federation.ldapService.createGroupMap(request(config.id));

      // Assert
      expect(await federation.ldapGroupMapStore.listByConfigId(config.id)).toHaveLength(2);
    });

    test("skips the count when the plan has no cap", async () => {
      // Setup
      const federation = setup();
      const config = await seedGroupMapping(federation);
      const count = vi.spyOn(federation.ldapGroupMapStore, "countByConfigId");

      // Action
      await federation.ldapService.createGroupMap(request(config.id));

      // Assert
      expect(count).not.toHaveBeenCalled();
    });
  });
});

describe("LdapService.deleteGroupMap", () => {
  test("deletes the map and names the group it pointed to", async () => {
    // Setup
    const federation = setup();
    const config = await seedConfig(federation);
    federation.orgGroups.push({ id: "group-id", orgId: ORG_ID, slug: "engineers", name: "Engineers" });
    const map = await federation.ldapGroupMapStore.insert(
      LdapGroupMap.create({ ldapConfigId: config.id, ldapGroupCN: "Engineers", groupId: "group-id" })
    );

    // Action
    const deleted = await federation.ldapService.deleteGroupMap({
      actor,
      ldapConfigId: config.id,
      ldapGroupMapId: map?.id as string
    });

    // Assert
    expect(deleted).toMatchObject({ id: map?.id, groupSlug: "engineers", organizationName: `org ${ORG_ID}` });
    expect(await federation.ldapGroupMapStore.listByConfigId(config.id)).toEqual([]);
  });

  test("answers not found for a map the config does not have", async () => {
    // Setup
    const federation = setup();
    const config = await seedConfig(federation);

    // Action
    const result = federation.ldapService.deleteGroupMap({ actor, ldapConfigId: config.id, ldapGroupMapId: "missing" });

    // Assert
    await expect(result).rejects.toThrow(
      new EntityNotFoundError({
        message: `LDAP group map with ID 'missing' not found in LDAP configuration with ID '${config.id}'`
      })
    );
  });

  test("answers not found for another org's config", async () => {
    // Setup
    const federation = setup();
    const config = await seedConfig(federation, { orgId: OTHER_ORG_ID });

    // Action
    const result = federation.ldapService.deleteGroupMap({ actor, ldapConfigId: config.id, ldapGroupMapId: "any" });

    // Assert
    await expect(result).rejects.toThrow(
      new EntityNotFoundError({
        message: `Failed to find organization LDAP data with ID '${config.id}' in organization with ID ${ORG_ID}`
      })
    );
  });
});

describe("LdapService.testConnection", () => {
  test("refuses a private address without connecting", async () => {
    // Setup
    const federation = setup();
    federation.urlPolicy.refused.add("ldap://127.0.0.1:389");

    // Action
    const result = federation.ldapService.testConnection({ actor, ...connection, url: "ldap://127.0.0.1:389" });

    // Assert
    await expect(result).rejects.toThrow("Local IPs not allowed as URL");
    expect(federation.ldapClient.connections).toEqual([]);
  });

  test("returns false without connecting when the hostname does not resolve", async () => {
    // Setup
    const federation = setup();
    federation.urlPolicy.unresolvable.add("ldap.example.com");

    // Action
    const result = federation.ldapService.testConnection({ actor, ...connection, url: "ldap://ldap.example.com:389" });

    // Assert
    await expect(result).resolves.toBe(false);
    expect(federation.ldapClient.connections).toEqual([]);
  });

  test("connects to a public address", async () => {
    // Setup
    const federation = setup();

    // Action
    const result = federation.ldapService.testConnection({ actor, ...connection, url: "ldap://8.8.8.8:389" });

    // Assert
    await expect(result).resolves.toBe(true);
    expect(federation.ldapClient.connections).toEqual([expect.objectContaining({ url: "ldap://8.8.8.8:389" })]);
  });

  test("refuses a client certificate without its key", async () => {
    // Setup
    const federation = setup();

    // Action
    const result = federation.ldapService.testConnection({ actor, ...connection, clientCertificate: "client-cert" });

    // Assert
    await expect(result).rejects.toThrow(
      "clientCertificate and clientKeyCertificate must be provided together for mTLS."
    );
  });

  test("refuses an org whose plan has no LDAP", async () => {
    // Setup
    const federation = setup({ plan: { ldap: false } });

    // Action
    const result = federation.ldapService.testConnection({ actor, ...connection });

    // Assert
    await expect(result).rejects.toThrow(
      "Failed to test LDAP connection due to plan restriction. Upgrade plan to test the LDAP connection."
    );
  });

  test("refuses an actor who cannot create LDAP settings", async () => {
    // Setup
    const federation = setup();
    federation.setAbility(ability([OrgPermissionActions.Read]));

    // Action
    const result = federation.ldapService.testConnection({ actor, ...connection });

    // Assert
    await expect(result).rejects.toThrow(PermissionDeniedError);
  });
});
