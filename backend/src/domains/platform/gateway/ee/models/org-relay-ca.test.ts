import { randomUUID } from "node:crypto";

import { orgRelayCaKeys } from "../testing/relay-ca-fixture";
import { OrgRelayCa } from "./org-relay-ca";

const NOW = new Date("2026-06-01T12:00:00.000Z");

describe("OrgRelayCa.create", () => {
  test("should hold every key for the org under a new id", () => {
    // Setup
    const orgId = randomUUID();
    const keys = orgRelayCaKeys();

    // Action
    const ca = OrgRelayCa.create({ ...keys, orgId }, NOW);
    const other = OrgRelayCa.create({ ...keys, orgId }, NOW);

    // Assert
    expect(ca.toJSON()).toEqual({ ...keys, id: ca.id, orgId, createdAt: NOW, updatedAt: NOW });
    expect(ca.id).not.toBe(other.id);
    for (const [column, value] of Object.entries(keys)) {
      expect(ca[column as keyof typeof keys], column).toBe(value);
    }
  });
});

describe("OrgRelayCa.restore", () => {
  test("should give back the record it was restored from", () => {
    // Setup
    const record = OrgRelayCa.create({ ...orgRelayCaKeys(), orgId: randomUUID() }, NOW).toJSON();

    // Action
    const ca = OrgRelayCa.restore(record);

    // Assert
    expect(ca.toJSON()).toEqual(record);
  });
});
