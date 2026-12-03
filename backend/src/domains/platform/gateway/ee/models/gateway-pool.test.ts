import { RuleViolationError } from "@app/domains/lib/errors";

import { GatewayPool } from "./gateway-pool";

const now = new Date("2026-06-01T12:00:00Z");

describe("GatewayPool.create", () => {
  test("should create a pool in the org with a fresh id", () => {
    // Setup
    const input = { orgId: "org-1", name: "pool-1" };

    // Action
    const pool = GatewayPool.create(input, now);

    // Assert
    expect(pool.toJSON()).toEqual({ id: pool.id, orgId: "org-1", name: "pool-1", createdAt: now, updatedAt: now });
    expect(GatewayPool.create(input, now).id).not.toBe(pool.id);
  });

  test("should refuse an empty name", () => {
    // Setup
    const input = { orgId: "org-1", name: "" };

    // Action
    const create = () => GatewayPool.create(input, now);

    // Assert
    expect(create).toThrow(RuleViolationError);
  });
});

describe("GatewayPool.restore", () => {
  test("should rebuild the same record with toJSON", () => {
    // Setup
    const record = { id: "pool-1", orgId: "org-1", name: "pool", createdAt: now, updatedAt: now };

    // Action
    const json = GatewayPool.restore(record).toJSON();

    // Assert
    expect(json).toEqual(record);
  });
});
