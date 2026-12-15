import { instanceRelayCaKeys } from "../testing/relay-ca-fixture";
import { InstanceRelayCa } from "./instance-relay-ca";

const NOW = new Date("2026-06-01T12:00:00.000Z");

describe("InstanceRelayCa.create", () => {
  test("should hold every key under the fixed instance id", () => {
    // Setup
    const keys = instanceRelayCaKeys();

    // Action
    const ca = InstanceRelayCa.create(keys, NOW);

    // Assert
    expect(ca.toJSON()).toEqual({ ...keys, id: InstanceRelayCa.ID, createdAt: NOW, updatedAt: NOW });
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
