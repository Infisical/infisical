import { describe, expect, test } from "vitest";

import { RuleViolationError } from "@app/domains/lib/errors";

import { GatewayRoute } from "./gateway-route";

describe("GatewayRoute", () => {
  test("treats a missing gateway and a null one as the same route", () => {
    expect(GatewayRoute.of({ gatewayId: "gw-1" }).differsFrom({ gatewayId: "gw-1", gatewayPoolId: null })).toBe(false);
    expect(GatewayRoute.of({}).differsFrom({ gatewayId: null, gatewayPoolId: undefined })).toBe(false);
  });

  test("notices a move to another gateway or to a pool", () => {
    expect(GatewayRoute.of({ gatewayId: "gw-1" }).differsFrom({ gatewayId: "gw-2" })).toBe(true);
    expect(GatewayRoute.of({ gatewayId: "gw-1" }).differsFrom({ gatewayPoolId: "pool-1" })).toBe(true);
  });

  test("refuses a request that names both a gateway and a pool", () => {
    expect(() => GatewayRoute.assertSingleTarget({ gatewayId: "gw-1", gatewayPoolId: "pool-1" })).toThrow(
      RuleViolationError
    );
    expect(() => GatewayRoute.of({ gatewayId: "gw-1", gatewayPoolId: "pool-1" })).toThrow(RuleViolationError);
  });

  test("reads back a stored row that holds both, so it can still be moved", () => {
    const stored = GatewayRoute.restore({ gatewayId: "gw-1", gatewayPoolId: "pool-1" });

    expect(stored.withRequested({ gatewayId: "gw-2" })).toMatchObject({ gatewayId: "gw-2", gatewayPoolId: null });
  });

  test("selecting a pool clears the gateway, and selecting a gateway clears the pool", () => {
    expect(GatewayRoute.of({ gatewayId: "gw-1" }).withRequested({ gatewayPoolId: "pool-1" })).toMatchObject({
      gatewayId: null,
      gatewayPoolId: "pool-1"
    });
    expect(GatewayRoute.of({ gatewayPoolId: "pool-1" }).withRequested({ gatewayId: "gw-1" })).toMatchObject({
      gatewayId: "gw-1",
      gatewayPoolId: null
    });
  });

  test("clearing the gateway leaves a pool alone, and an empty request changes nothing", () => {
    const onPool = GatewayRoute.of({ gatewayPoolId: "pool-1" });

    expect(onPool.withRequested({ gatewayId: null })).toMatchObject({ gatewayId: null, gatewayPoolId: "pool-1" });
    expect(onPool.withRequested({})).toBe(onPool);
    expect(GatewayRoute.of({ gatewayId: "gw-1" }).withRequested({ gatewayId: null }).isDirect).toBe(true);
  });
});
