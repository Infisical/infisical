import { randomUUID } from "node:crypto";

import { RuleViolationError } from "@app/domains/lib/errors";

import { Relay } from "./relay";

const NOW = new Date("2026-06-01T12:00:00.000Z");
const ago = (ms: number) => new Date(NOW.getTime() - ms);

const relayWith = ({ heartbeat, healthAlertedAt }: { heartbeat: Date | null; healthAlertedAt: Date | null }) =>
  Relay.restore({
    ...Relay.create({ name: "relay", host: "relay.example.com", orgId: randomUUID() }, ago(10 * 3600_000)).toJSON(),
    heartbeat,
    healthAlertedAt
  });

describe("Relay.create", () => {
  test("should start an org relay with no heartbeat, no alert and token version 0", () => {
    // Setup
    const orgId = randomUUID();
    const identityId = randomUUID();

    // Action
    const relay = Relay.create({ name: "relay-1", host: "relay.example.com", orgId, identityId }, NOW);

    // Assert
    expect(relay.toJSON()).toEqual({
      id: relay.id,
      orgId,
      identityId,
      name: "relay-1",
      host: "relay.example.com",
      heartbeat: null,
      healthAlertedAt: null,
      tokenVersion: 0,
      createdAt: NOW,
      updatedAt: NOW
    });
    expect(relay.isInstanceRelay()).toBe(false);
  });

  test("should create an instance relay when orgId is null", () => {
    // Setup
    const input = { name: "shared", host: "relay.example.com", orgId: null };

    // Action
    const relay = Relay.create(input);

    // Assert
    expect(relay.isInstanceRelay()).toBe(true);
    expect(relay.identityId).toBeNull();
  });

  test("should refuse an empty name", () => {
    // Setup
    const input = { name: "", host: "relay.example.com", orgId: randomUUID() };

    // Action
    const create = () => Relay.create(input);

    // Assert
    expect(create).toThrow(new RuleViolationError({ message: "Relay name is required" }));
  });

  test("should refuse an empty host", () => {
    // Setup
    const input = { name: "relay", host: "", orgId: randomUUID() };

    // Action
    const create = () => Relay.create(input);

    // Assert
    expect(create).toThrow(new RuleViolationError({ message: "Relay host is required" }));
  });
});

describe("Relay.restore", () => {
  test("should read missing optional columns as null", () => {
    // Setup
    const record = { id: randomUUID(), name: "r", host: "h", tokenVersion: 3, createdAt: NOW, updatedAt: NOW };

    // Action
    const relay = Relay.restore(record);

    // Assert
    expect(relay.toJSON()).toEqual({
      ...record,
      orgId: null,
      identityId: null,
      heartbeat: null,
      healthAlertedAt: null
    });
  });
});

describe("Relay.isHeartbeatStale", () => {
  const HOUR = Relay.HEARTBEAT_STALE_AFTER_MS;

  test.each([
    { label: "no heartbeat", heartbeat: null, healthAlertedAt: null, stale: false },
    { label: "a heartbeat within the hour", heartbeat: ago(HOUR - 1000), healthAlertedAt: null, stale: false },
    { label: "a heartbeat exactly an hour old", heartbeat: ago(HOUR), healthAlertedAt: null, stale: false },
    { label: "a stale heartbeat never alerted", heartbeat: ago(HOUR + 1000), healthAlertedAt: null, stale: true },
    { label: "a stale heartbeat alerted after it", heartbeat: ago(2 * HOUR), healthAlertedAt: ago(HOUR), stale: false },
    {
      label: "a stale heartbeat alerted at the same instant",
      heartbeat: ago(2 * HOUR),
      healthAlertedAt: ago(2 * HOUR),
      stale: false
    },
    {
      label: "a newer stale heartbeat after an earlier alert",
      heartbeat: ago(2 * HOUR),
      healthAlertedAt: ago(3 * HOUR),
      stale: true
    }
  ])("should answer $stale for $label", ({ heartbeat, healthAlertedAt, stale }) => {
    // Setup
    const relay = relayWith({ heartbeat, healthAlertedAt });

    // Action
    const result = relay.isHeartbeatStale(NOW);

    // Assert
    expect(result).toBe(stale);
  });
});
