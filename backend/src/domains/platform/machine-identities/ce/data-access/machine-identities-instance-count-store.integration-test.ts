import { poolStoreConnection } from "@app/domains/lib/data-access";
import { setupIntegration } from "@app/domains/lib/testing/integration";
import { randomId } from "@app/domains/lib/testing/integration/run";

import { AccessTokenPolicy } from "../models/access-token-policy";
import { Identity } from "../models/identity";
import { tokenAuthFactory, universalAuthFactory } from "../testing/auth-method-factories";
import { IdentityStore } from "./identity-store";
import { MachineIdentitiesInstanceCountStore } from "./machine-identities-instance-count-store";
import { TokenAuthStore } from "./token-auth-store";
import { UniversalAuthStore } from "./universal-auth-store";

describe("MachineIdentitiesInstanceCountStore.getInstanceCounts", () => {
  const h = setupIntegration({ freshDatabase: true });

  test("should count identities and break auth methods down by the methods in use", async () => {
    // Setup
    const connection = poolStoreConnection(h.db, () => h.db);
    const org = await h.factories.organization();
    const newIdentityId = async () => {
      const identity = Identity.create({ name: `identity-${randomId()}`, orgId: org.id });
      await new IdentityStore(connection).insert(identity);
      return identity.id;
    };
    const policy = AccessTokenPolicy.create({
      accessTokenTTL: 3600,
      accessTokenMaxTTL: 7200,
      accessTokenNumUsesLimit: 0,
      accessTokenPeriod: 0,
      accessTokenTrustedIps: []
    });
    const first = await newIdentityId();
    await new TokenAuthStore(connection).insert(tokenAuthFactory.create(first, policy));
    await new UniversalAuthStore(connection).insert(universalAuthFactory.create(first, policy));
    await new TokenAuthStore(connection).insert(tokenAuthFactory.create(await newIdentityId(), policy));
    await newIdentityId();

    // Action
    const counts = await new MachineIdentitiesInstanceCountStore(connection).getInstanceCounts();

    // Assert
    expect(counts).toEqual({
      identities: 3,
      authMethods: 3,
      authMethodBreakdown: { "token-auth": 2, "universal-auth": 1 }
    });
  });
});
