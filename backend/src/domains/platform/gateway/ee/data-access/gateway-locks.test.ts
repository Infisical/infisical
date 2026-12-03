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
