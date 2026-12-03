import { PgSqlLock } from "@app/keystore/keystore";

import { GATEWAY_LOCK_IDS, noGatewayLocks } from "./gateway-locks";

describe("noGatewayLocks", () => {
  test("should refuse every lock outside a transaction", async () => {
    // Setup
    const takes = [
      () => noGatewayLocks.instanceRelayCaInit(),
      () => noGatewayLocks.orgGatewayCaInit("org-1"),
      () => noGatewayLocks.orgRelayCaInit("org-1"),
      () => noGatewayLocks.pamSessionKey("gateway-1"),
      () => noGatewayLocks.createGateway("org-1")
    ];

    // Action
    const results = await Promise.allSettled(takes.map((take) => take()));

    // Assert
    expect(results.map((result) => result.status)).toEqual(Array(5).fill("rejected"));
  });
});

describe("GATEWAY_LOCK_IDS", () => {
  test("should derive a different id per org", () => {
    // Setup
    const orgs = ["org-1", "org-2"];

    // Action
    const ids = orgs.map((orgId) => GATEWAY_LOCK_IDS.createGateway(orgId));

    // Assert
    expect(ids[0]).not.toBe(ids[1]);
  });
});

describe("GATEWAY_LOCK_IDS parity", () => {
  test("should take the same ids as the legacy PgSqlLock", () => {
    // Setup
    const orgId = "6f1c1a52-6a4b-4b8e-9c1f-3f6b8b2a9d10";
    const gatewayId = "0b7b1c3e-2f5d-4e8a-9a6c-1d2e3f4a5b6c";

    // Action
    const ids = [
      GATEWAY_LOCK_IDS.instanceRelayCaInit(),
      GATEWAY_LOCK_IDS.orgGatewayCaInit(orgId),
      GATEWAY_LOCK_IDS.orgRelayCaInit(orgId),
      GATEWAY_LOCK_IDS.pamSessionKey(gatewayId),
      GATEWAY_LOCK_IDS.createGateway(orgId)
    ];

    // Assert
    expect(ids).toEqual([
      PgSqlLock.InstanceRelayConfigInit(),
      PgSqlLock.OrgGatewayV2Init(orgId),
      PgSqlLock.OrgRelayConfigInit(orgId),
      PgSqlLock.GatewayPamSessionKey(gatewayId),
      PgSqlLock.CreateGateway(orgId)
    ]);
  });
});
