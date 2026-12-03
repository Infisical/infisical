import { randomUUID } from "node:crypto";

import { instanceRelayCaKeys, orgRelayCaKeys } from "../testing/relay-ca-fixture";
import { INSTANCE_RELAY_CA_ID, InstanceRelayCa, OrgRelayCa } from "./relay-ca";

const NOW = new Date("2026-06-01T12:00:00.000Z");

describe("InstanceRelayCa.create", () => {
  test("should hold every key under the fixed instance id", () => {
    // Setup
    const keys = instanceRelayCaKeys();

    // Action
    const ca = InstanceRelayCa.create(keys, NOW);

    // Assert
    expect(ca.toJSON()).toEqual({ ...keys, id: INSTANCE_RELAY_CA_ID, createdAt: NOW, updatedAt: NOW });
    for (const [column, value] of Object.entries(keys)) {
      expect(ca[column as keyof typeof keys], column).toBe(value);
    }
  });
});

describe("InstanceRelayCa.restore", () => {
  test("should give back the record it was restored from", () => {
    // Setup
    const record = InstanceRelayCa.create(instanceRelayCaKeys(), NOW).toJSON();

    // Action
    const ca = InstanceRelayCa.restore(record);

    // Assert
    expect(ca.toJSON()).toEqual(record);
  });
});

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
