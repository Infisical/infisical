import { randomUUID } from "node:crypto";

import { StateConflictError } from "@app/domains/lib/errors";

import { OidcConfig, TOidcConfigSettings } from "../models/oidc-config";
import { TOidcConfigStore } from "../services/dependencies";
import { InMemoryOidcConfigStore } from "./in-memory-oidc-config-store";

// A config hangs off an org, so each backend creates its own.
export type TOidcConfigStoreFixture = {
  oidcConfigStore: TOidcConfigStore;
  newOrg: () => Promise<string>;
};

export const inMemoryOidcConfigStoreFixture = async (): Promise<TOidcConfigStoreFixture> => ({
  oidcConfigStore: new InMemoryOidcConfigStore(),
  newOrg: async () => randomUUID()
});

export const oidcSettings = (overrides: Partial<TOidcConfigSettings> = {}): TOidcConfigSettings => ({
  configurationType: "discoveryURL",
  discoveryURL: "https://idp.example.com/.well-known/openid-configuration",
  allowedEmailDomains: "example.com",
  isActive: true,
  manageGroupMemberships: false,
  mfaAmrValues: ["mfa"],
  encryptedOidcClientId: Buffer.from("client-id"),
  encryptedOidcClientSecret: Buffer.from("client-secret"),
  ...overrides
});

export const describeOidcConfigStoreContract = (name: string, setup: () => Promise<TOidcConfigStoreFixture>) => {
  describe(`OidcConfigStore contract: ${name}`, () => {
    test("should insert a config and find it by org, and by org only while active", async () => {
      // Setup
      const { oidcConfigStore, newOrg } = await setup();
      const [orgId, inactiveOrgId] = await Promise.all([newOrg(), newOrg()]);
      await oidcConfigStore.insert(OidcConfig.create({ orgId: inactiveOrgId, ...oidcSettings({ isActive: false }) }));

      // Action
      const inserted = await oidcConfigStore.insert(OidcConfig.create({ orgId, ...oidcSettings() }));

      // Assert
      expect((await oidcConfigStore.findByOrgId(orgId))?.toJSON()).toMatchObject({
        id: inserted.id,
        mfaAmrValues: ["mfa"],
        jwtSignatureAlgorithm: "RS256",
        mfaClaimName: "amr"
      });
      expect((await oidcConfigStore.findActiveByOrgId(orgId))?.id).toBe(inserted.id);
      expect(await oidcConfigStore.findActiveByOrgId(inactiveOrgId)).toBeNull();
      expect((await oidcConfigStore.findByOrgId(inactiveOrgId))?.isActive).toBe(false);
    });

    test("should refuse a second config for the same org", async () => {
      // Setup
      const { oidcConfigStore, newOrg } = await setup();
      const orgId = await newOrg();
      const first = await oidcConfigStore.insert(OidcConfig.create({ orgId, ...oidcSettings() }));

      // Action
      const second = oidcConfigStore.insert(OidcConfig.create({ orgId, ...oidcSettings({ issuer: "other" }) }));

      // Assert
      await expect(second).rejects.toThrow(StateConflictError);
      await expect(second).rejects.toThrow(`An OIDC configuration already exists for organization with ID '${orgId}'.`);
      expect((await oidcConfigStore.findByOrgId(orgId))?.id).toBe(first.id);
    });

    test("should keep a concurrent sign-in's last use when a change leaves the connection as it was", async () => {
      // Setup
      const { oidcConfigStore, newOrg } = await setup();
      const orgId = await newOrg();
      const config = await oidcConfigStore.insert(OidcConfig.create({ orgId, ...oidcSettings() }));
      const signIn = (await oidcConfigStore.findByOrgId(orgId))!;
      signIn.recordUse(new Date("2026-01-01T00:00:00Z"));
      await oidcConfigStore.saveLastUsed(signIn);
      config.reconfigure({ mfaClaimName: "acr", manageGroupMemberships: true }, { secretsChanged: false });

      // Action
      const saved = await oidcConfigStore.saveConfiguration(config);

      // Assert
      expect(saved?.toJSON()).toMatchObject({ mfaClaimName: "acr", manageGroupMemberships: true });
      expect(saved?.lastUsed).toEqual(new Date("2026-01-01T00:00:00Z"));
    });

    test("should clear the last use when a change resets it", async () => {
      // Setup
      const { oidcConfigStore, newOrg } = await setup();
      const orgId = await newOrg();
      const config = await oidcConfigStore.insert(OidcConfig.create({ orgId, ...oidcSettings() }));
      config.recordUse();
      await oidcConfigStore.saveLastUsed(config);
      config.reconfigure({ issuer: "https://new-issuer.example.com" }, { secretsChanged: false });

      // Action
      const saved = await oidcConfigStore.saveConfiguration(config);

      // Assert
      expect(saved?.toJSON().issuer).toBe("https://new-issuer.example.com");
      expect(saved?.hasBeenUsed).toBe(false);
    });

    test("should return the deleted config, and null for one already gone", async () => {
      // Setup
      const { oidcConfigStore, newOrg } = await setup();
      const orgId = await newOrg();
      const config = await oidcConfigStore.insert(OidcConfig.create({ orgId, ...oidcSettings() }));

      // Action
      const deleted = await oidcConfigStore.delete(config.id);
      const again = await oidcConfigStore.delete(config.id);
      const saved = await oidcConfigStore.saveConfiguration(config);

      // Assert
      expect(deleted?.id).toBe(config.id);
      expect(again).toBeNull();
      expect(saved).toBeNull();
      expect(await oidcConfigStore.findByOrgId(orgId)).toBeNull();
    });

    test("should list the given orgs that have an active config, once each", async () => {
      // Setup
      const { oidcConfigStore, newOrg } = await setup();
      const [activeOrgId, inactiveOrgId, bareOrgId] = await Promise.all([newOrg(), newOrg(), newOrg()]);
      await oidcConfigStore.insert(OidcConfig.create({ orgId: activeOrgId, ...oidcSettings() }));
      await oidcConfigStore.insert(OidcConfig.create({ orgId: inactiveOrgId, ...oidcSettings({ isActive: false }) }));

      // Action
      const orgIds = await oidcConfigStore.listActiveOrgIds([activeOrgId, inactiveOrgId, bareOrgId, activeOrgId]);

      // Assert
      expect(orgIds).toEqual([activeOrgId]);
      expect(await oidcConfigStore.listActiveOrgIds([])).toEqual([]);
    });
  });
};
