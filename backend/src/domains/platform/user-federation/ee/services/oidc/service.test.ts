import { randomUUID } from "node:crypto";

import { OidcConfig } from "../../models/oidc-config";
import { InMemoryOidcConfigStore } from "../../testing/in-memory-oidc-config-store";
import { oidcSettings } from "../../testing/oidc-config-store-contract";
import { OidcService } from "./service";

describe("OidcService.managesGroupMemberships", () => {
  const build = async (config?: { isActive: boolean; manageGroupMemberships: boolean }) => {
    const store = new InMemoryOidcConfigStore();
    const orgId = randomUUID();
    if (config) await store.insert(OidcConfig.create({ orgId, ...oidcSettings(config) }));
    return { service: new OidcService(store), orgId };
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
