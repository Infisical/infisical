import { randomUUID } from "node:crypto";

import { extractIPDetails } from "@app/lib/ip";

import { AccessTokenPolicy } from "../models/access-token-policy";
import { UniversalAuth } from "../models/universal-auth";
import { TUniversalAuthStore } from "../services/dependencies";
import { LOCKOUT_DEFAULTS, universalAuthFactory } from "./auth-method-factories";
import { describeAuthMethodStoreContract } from "./auth-method-store-contract";

export type TUniversalAuthStoreFixture = { store: TUniversalAuthStore; newIdentityId: () => Promise<string> };

const policy = AccessTokenPolicy.create({
  accessTokenTTL: 3600,
  accessTokenMaxTTL: 7200,
  accessTokenNumUsesLimit: 0,
  accessTokenPeriod: 0,
  accessTokenTrustedIps: []
});

export const describeUniversalAuthStoreContract = (name: string, setup: () => Promise<TUniversalAuthStoreFixture>) => {
  describe(`UniversalAuthStore contract: ${name}`, () => {
    describeAuthMethodStoreContract("shared", setup, universalAuthFactory);

    test("should find a config by client ID and keep its client secret trusted IPs", async () => {
      // Setup
      const { store, newIdentityId } = await setup();
      const universalAuth = UniversalAuth.create({
        identityId: await newIdentityId(),
        policy,
        clientSecretTrustedIps: [extractIPDetails("10.1.0.0/16")],
        lockout: LOCKOUT_DEFAULTS
      });
      await store.insert(universalAuth);

      // Action
      const found = await store.findByClientId(universalAuth.clientId);
      const missing = await store.findByClientId(randomUUID());

      // Assert
      expect(found?.toJSON()).toMatchObject({
        id: universalAuth.id,
        clientId: universalAuth.clientId,
        clientSecretTrustedIps: [extractIPDetails("10.1.0.0/16")],
        ...LOCKOUT_DEFAULTS
      });
      expect(missing).toBeNull();
    });
  });
};
