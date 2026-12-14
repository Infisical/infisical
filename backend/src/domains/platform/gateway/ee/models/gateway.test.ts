import { RuleViolationError } from "@app/domains/lib/errors";

import { GatewayTransport } from "../../ce/models/gateway-transport";
import { Gateway, TGatewayRecord } from "./gateway";

const now = new Date("2026-06-01T12:00:00Z");
const secondsAgo = (seconds: number) => new Date(now.getTime() - seconds * 1000);
const HOUR = 3600;

const gateway = (overrides: Partial<TGatewayRecord> = {}) =>
  Gateway.restore({
    ...Gateway.create({ orgId: "00000000-0000-4000-8000-000000000001", name: "gw" }, now).toJSON(),
    ...overrides
  });

describe("Gateway.create", () => {
  test("should start a gateway unprobed, at token version 0, with what the registration wrote", () => {
    // Setup
    const input = { orgId: "org-1", name: "gw-1", identityId: "identity-1", relayId: "relay-1", cliVersion: "0.40.0" };

    // Action
    const created = Gateway.create(input, now);

    // Assert
    expect(created.toJSON()).toEqual({
      id: created.id,
      orgId: "org-1",
      identityId: "identity-1",
      relayId: "relay-1",
      name: "gw-1",
      heartbeat: null,
      encryptedPamSessionKey: null,
      healthAlertedAt: null,
      tokenVersion: 0,
      heartbeatTTL: null,
      capabilities: null,
      directAddress: null,
      directHeartbeat: null,
      cliVersion: "0.40.0",
      cliVersionReportedAt: null,
      reportedStatus: null,
      reportedStatusAt: null,
      probeStatus: null,
      probeStatusAt: null,
      createdAt: now,
      updatedAt: now
    });
  });

  test("should refuse an empty name", () => {
    // Setup
    const input = { orgId: "org-1", name: "" };

    // Action
    const create = () => Gateway.create(input, now);

    // Assert
    expect(create).toThrow(RuleViolationError);
    expect(create).toThrow("Gateway name is required");
  });
});

describe("Gateway.restore", () => {
  test("should rebuild the same record with toJSON", () => {
    // Setup
    const record: TGatewayRecord = {
      ...gateway().toJSON(),
      relayId: "relay-1",
      heartbeat: secondsAgo(10),
      directAddress: "gw.internal:8443",
      directHeartbeat: secondsAgo(20),
      heartbeatTTL: 180,
      healthAlertedAt: secondsAgo(HOUR),
      encryptedPamSessionKey: Buffer.from("key"),
      capabilities: { pkcs11: true },
      tokenVersion: 3
    };

    // Action
    const json = Gateway.restore(record).toJSON();

    // Assert
    expect(json).toEqual(record);
  });
});

describe("Gateway.transports", () => {
  test.each([
    [{}, []],
    [{ directAddress: "gw.internal:8443" }, [GatewayTransport.Direct]],
    [{ relayId: "relay-1" }, [GatewayTransport.Relay]],
    [{ directAddress: "gw.internal:8443", relayId: "relay-1" }, [GatewayTransport.Direct, GatewayTransport.Relay]]
  ])("should list the configured transports for %j", (overrides, expected) => {
    // Setup
    const subject = gateway(overrides);

    // Action
    const transports = subject.transports();

    // Assert
    expect(transports).toEqual(expected);
  });
});

describe("Gateway.isReachable", () => {
  test.each([
    ["a fresh relay probe", { relayId: "r", heartbeat: secondsAgo(100), heartbeatTTL: 180 }, true],
    ["a fresh direct probe", { directAddress: "d:1", directHeartbeat: secondsAgo(100), heartbeatTTL: 180 }, true],
    ["a probe inside the buffer", { relayId: "r", heartbeat: secondsAgo(205), heartbeatTTL: 180 }, true],
    ["a probe past ttl and buffer", { relayId: "r", heartbeat: secondsAgo(211), heartbeatTTL: 180 }, false],
    ["a failed probe round", { relayId: "r", heartbeat: secondsAgo(10), heartbeatTTL: 0 }, false],
    ["no ttl reported", { relayId: "r", heartbeat: secondsAgo(10), heartbeatTTL: null }, false],
    ["never probed", { relayId: "r", heartbeatTTL: 180 }, false],
    ["a fresh relay probe but no relay", { heartbeat: secondsAgo(10), heartbeatTTL: 180 }, false],
    [
      "a stale direct probe and a fresh relay probe",
      {
        relayId: "r",
        heartbeat: secondsAgo(10),
        directAddress: "d:1",
        directHeartbeat: secondsAgo(HOUR),
        heartbeatTTL: 180
      },
      true
    ]
  ])("should answer for %s", (_, overrides, expected) => {
    // Setup
    const subject = gateway(overrides);

    // Action
    const reachable = subject.isReachable(now);

    // Assert
    expect(reachable).toBe(expected);
  });
});

describe("Gateway.isOfflineAlertDue", () => {
  const down = { relayId: "r", heartbeat: secondsAgo(2 * HOUR), heartbeatTTL: 180 };

  test.each([
    ["down and never alerted", down, true],
    ["never probed", { relayId: "r", heartbeatTTL: 180 }, false],
    ["reachable", { relayId: "r", heartbeat: secondsAgo(10), heartbeatTTL: 180 }, false],
    ["down for less than two missed check-ins", { relayId: "r", heartbeat: secondsAgo(300), heartbeatTTL: 0 }, false],
    ["already alerted this outage", { ...down, healthAlertedAt: secondsAgo(HOUR) }, false],
    ["alerted for an earlier outage over an hour ago", { ...down, healthAlertedAt: secondsAgo(3 * HOUR) }, true],
    [
      "alerted for an earlier outage within the hour",
      { relayId: "r", heartbeat: secondsAgo(1000), heartbeatTTL: 180, healthAlertedAt: secondsAgo(1200) },
      false
    ],
    ["down with its relay removed", { heartbeat: secondsAgo(2 * HOUR), heartbeatTTL: 180 }, true]
  ])("should answer for a gateway %s", (_, overrides, expected) => {
    // Setup
    const subject = gateway(overrides);

    // Action
    const due = subject.isOfflineAlertDue(now);

    // Assert
    expect(due).toBe(expected);
  });
});

describe("Gateway.rearmsOfflineAlert", () => {
  test("should re-arm when a cleared heartbeat is newer than the last alert", () => {
    // Setup
    const subject = gateway({ heartbeat: secondsAgo(10), healthAlertedAt: secondsAgo(HOUR) });

    // Action
    const rearms = subject.rearmsOfflineAlert({ heartbeat: null });

    // Assert
    expect(rearms).toBe(true);
  });

  test("should not re-arm when the cleared heartbeat predates the last alert", () => {
    // Setup
    const subject = gateway({ directHeartbeat: secondsAgo(2 * HOUR), healthAlertedAt: secondsAgo(HOUR) });

    // Action
    const rearms = subject.rearmsOfflineAlert({ directHeartbeat: null });

    // Assert
    expect(rearms).toBe(false);
  });

  test("should not re-arm a gateway never alerted, or when no heartbeat is cleared", () => {
    // Setup
    const neverAlerted = gateway({ heartbeat: secondsAgo(10) });
    const alerted = gateway({ heartbeat: secondsAgo(10), healthAlertedAt: secondsAgo(HOUR) });

    // Action
    const results = [
      neverAlerted.rearmsOfflineAlert({ heartbeat: null }),
      alerted.rearmsOfflineAlert({ heartbeat: now })
    ];

    // Assert
    expect(results).toEqual([false, false]);
  });

  describe("across a gateway's transports", () => {
    const alertedAt = new Date("2026-11-24T10:05:00Z");
    const beforeAlert = new Date("2026-11-24T09:00:00Z");
    const afterAlert = new Date("2026-11-24T10:20:00Z");

    test("should re-arm when a dropped transport recovered after the alert", () => {
      // Setup
      const subject = gateway({ heartbeat: beforeAlert, directHeartbeat: afterAlert, healthAlertedAt: alertedAt });

      // Action
      const rearms = subject.rearmsOfflineAlert({ heartbeat: beforeAlert, directHeartbeat: null });

      // Assert
      expect(rearms).toBe(true);
    });

    test("should keep the stamp when a new direct address mid-outage clears a heartbeat older than the alert", () => {
      // Setup
      const subject = gateway({ heartbeat: beforeAlert, directHeartbeat: beforeAlert, healthAlertedAt: alertedAt });

      // Action
      const rearms = subject.rearmsOfflineAlert({ heartbeat: beforeAlert, directHeartbeat: null });

      // Assert
      expect(rearms).toBe(false);
    });

    test("should keep the hourly floor when a restart with the same transports clears nothing", () => {
      // Setup
      const subject = gateway({ heartbeat: afterAlert, directHeartbeat: afterAlert, healthAlertedAt: alertedAt });

      // Action
      const rearms = subject.rearmsOfflineAlert({ heartbeat: afterAlert, directHeartbeat: afterAlert });

      // Assert
      expect(rearms).toBe(false);
    });

    test("should have nothing to re-arm on a gateway that was never alerted", () => {
      // Setup
      const subject = gateway({ heartbeat: afterAlert, healthAlertedAt: null });

      // Action
      const rearms = subject.rearmsOfflineAlert({ heartbeat: null, directHeartbeat: null });

      // Assert
      expect(rearms).toBe(false);
    });
  });
});

describe("Gateway.lastSeenAt", () => {
  test("should be the newer of the two probes, or null when never probed", () => {
    // Setup
    const probed = gateway({ heartbeat: secondsAgo(100), directHeartbeat: secondsAgo(50) });

    // Action
    const results = [probed.lastSeenAt(), gateway().lastSeenAt()];

    // Assert
    expect(results).toEqual([secondsAgo(50), null]);
  });
});
