import { randomUUID } from "node:crypto";

import { StateConflictError } from "@app/domains/lib/errors";

import { LdapConfig, TLdapConfigSettings } from "../models/ldap-config";
import { TLdapConfigStore } from "../services/dependencies";
import { InMemoryLdapConfigStore } from "./in-memory-ldap-config-store";

// A config hangs off an org, so each backend creates its own.
export type TLdapConfigStoreFixture = {
  ldapConfigStore: TLdapConfigStore;
  newOrg: () => Promise<string>;
};

export const inMemoryLdapConfigStoreFixture = async (): Promise<TLdapConfigStoreFixture> => ({
  ldapConfigStore: new InMemoryLdapConfigStore(),
  newOrg: async () => randomUUID()
});

export const ldapSettings = (overrides: Partial<TLdapConfigSettings> = {}): TLdapConfigSettings => ({
  isActive: true,
  url: "ldaps://ldap.example.com:636",
  searchBase: "ou=people,dc=example,dc=com",
  groupSearchBase: "ou=groups,dc=example,dc=com",
  encryptedLdapBindDN: Buffer.from("bind-dn"),
  encryptedLdapBindPass: Buffer.from("bind-pass"),
  encryptedLdapCaCertificate: Buffer.from("ca"),
  ...overrides
});

export const describeLdapConfigStoreContract = (name: string, setup: () => Promise<TLdapConfigStoreFixture>) => {
  describe(`LdapConfigStore contract: ${name}`, () => {
    test("should insert a config and find it by org, by org only while active, and by id only in its org", async () => {
      // Setup
      const { ldapConfigStore, newOrg } = await setup();
      const [orgId, inactiveOrgId] = await Promise.all([newOrg(), newOrg()]);
      await ldapConfigStore.insert(LdapConfig.create({ orgId: inactiveOrgId, ...ldapSettings({ isActive: false }) }));

      // Action
      const inserted = await ldapConfigStore.insert(LdapConfig.create({ orgId, ...ldapSettings() }));

      // Assert
      expect((await ldapConfigStore.findByOrgId(orgId))?.toJSON()).toMatchObject({
        id: inserted.id,
        searchFilter: "",
        groupSearchBase: "ou=groups,dc=example,dc=com",
        encryptedLdapClientCertificate: null
      });
      expect((await ldapConfigStore.findActiveByOrgId(orgId))?.id).toBe(inserted.id);
      expect(await ldapConfigStore.findActiveByOrgId(inactiveOrgId)).toBeNull();
      expect((await ldapConfigStore.findInOrg({ id: inserted.id, orgId }))?.id).toBe(inserted.id);
      expect(await ldapConfigStore.findInOrg({ id: inserted.id, orgId: inactiveOrgId })).toBeNull();
    });

    test("should refuse a second config for the same org", async () => {
      // Setup
      const { ldapConfigStore, newOrg } = await setup();
      const orgId = await newOrg();
      await ldapConfigStore.insert(LdapConfig.create({ orgId, ...ldapSettings() }));

      // Action
      const second = ldapConfigStore.insert(LdapConfig.create({ orgId, ...ldapSettings() }));

      // Assert
      await expect(second).rejects.toThrow(StateConflictError);
      await expect(second).rejects.toThrow(`An LDAP configuration already exists for organization with ID '${orgId}'.`);
    });

    test("should save a change, including removing the mTLS pair", async () => {
      // Setup
      const { ldapConfigStore, newOrg } = await setup();
      const orgId = await newOrg();
      const config = await ldapConfigStore.insert(
        LdapConfig.create({
          orgId,
          ...ldapSettings({
            encryptedLdapClientCertificate: Buffer.from("client-cert"),
            encryptedLdapClientKeyCertificate: Buffer.from("client-key")
          })
        })
      );
      config.reconfigure(
        {
          url: "ldaps://ldap2.example.com:636",
          encryptedLdapClientCertificate: null,
          encryptedLdapClientKeyCertificate: null
        },
        { credentialsChanged: true }
      );

      // Action
      const saved = await ldapConfigStore.saveConfiguration(config);

      // Assert
      expect(saved?.toJSON()).toMatchObject({
        url: "ldaps://ldap2.example.com:636",
        encryptedLdapClientCertificate: null,
        encryptedLdapClientKeyCertificate: null,
        encryptedLdapBindPass: Buffer.from("bind-pass")
      });
    });

    test("should keep a concurrent sign-in's last use when a change leaves the connection as it was", async () => {
      // Setup
      const { ldapConfigStore, newOrg } = await setup();
      const orgId = await newOrg();
      const config = await ldapConfigStore.insert(LdapConfig.create({ orgId, ...ldapSettings() }));
      const signIn = (await ldapConfigStore.findByOrgId(orgId))!;
      signIn.recordUse(new Date("2026-01-01T00:00:00Z"));
      await ldapConfigStore.saveLastUsed(signIn);
      config.reconfigure({ groupSearchBase: "ou=teams,dc=example,dc=com" }, { credentialsChanged: false });

      // Action
      const saved = await ldapConfigStore.saveConfiguration(config);

      // Assert
      expect(saved?.toJSON().groupSearchBase).toBe("ou=teams,dc=example,dc=com");
      expect(saved?.lastUsed).toEqual(new Date("2026-01-01T00:00:00Z"));
    });

    test("should clear the last use when a change resets it", async () => {
      // Setup
      const { ldapConfigStore, newOrg } = await setup();
      const orgId = await newOrg();
      const config = await ldapConfigStore.insert(LdapConfig.create({ orgId, ...ldapSettings() }));
      config.recordUse();
      await ldapConfigStore.saveLastUsed(config);
      config.reconfigure({ url: "ldaps://ldap3.example.com:636" }, { credentialsChanged: false });

      // Action
      const saved = await ldapConfigStore.saveConfiguration(config);

      // Assert
      expect(saved?.url).toBe("ldaps://ldap3.example.com:636");
      expect(saved?.lastUsed).toBeNull();
    });

    test("should return the deleted config, and null for one already gone", async () => {
      // Setup
      const { ldapConfigStore, newOrg } = await setup();
      const orgId = await newOrg();
      const config = await ldapConfigStore.insert(LdapConfig.create({ orgId, ...ldapSettings() }));

      // Action
      const deleted = await ldapConfigStore.delete(config.id);
      const again = await ldapConfigStore.delete(config.id);
      const saved = await ldapConfigStore.saveConfiguration(config);

      // Assert
      expect(deleted?.id).toBe(config.id);
      expect(again).toBeNull();
      expect(saved).toBeNull();
    });

    test("should list the given orgs that have an active config, once each", async () => {
      // Setup
      const { ldapConfigStore, newOrg } = await setup();
      const [activeOrgId, inactiveOrgId, bareOrgId] = await Promise.all([newOrg(), newOrg(), newOrg()]);
      await ldapConfigStore.insert(LdapConfig.create({ orgId: activeOrgId, ...ldapSettings() }));
      await ldapConfigStore.insert(LdapConfig.create({ orgId: inactiveOrgId, ...ldapSettings({ isActive: false }) }));

      // Action
      const orgIds = await ldapConfigStore.listActiveOrgIds([activeOrgId, inactiveOrgId, bareOrgId, activeOrgId]);

      // Assert
      expect(orgIds).toEqual([activeOrgId]);
      expect(await ldapConfigStore.listActiveOrgIds([])).toEqual([]);
    });
  });
};
