import { describe, expect, it } from "vitest";

import { GatewayCapability } from "@app/hooks/api/gateways-v2/types";

import {
  GATEWAY_CHECK_FAILED_REASON,
  GATEWAY_CHECKING_REASON,
  hostConnectionUnusableReason,
  unusableConnections,
  widenHint
} from "./job-form";

const prod = { id: "c-prod", name: "prod-readonly" };
const staging = { id: "c-staging", name: "staging-readonly" };

describe("connections the editor can't use", () => {
  it("are the selected connections missing from the ones the editor may use", () => {
    expect(unusableConnections([prod, staging], [{ id: "c-staging" }])).toEqual([prod]);
  });

  it("name each one in the hint for widening the scan", () => {
    expect(widenHint([prod, staging], "Adding a region", "remove regions")).toBe(
      "Adding a region needs permission to use every connection on this job, and you can't use prod-readonly, staging-readonly. You can still remove regions."
    );
  });

  it("give no hint when the editor can use every connection", () => {
    expect(
      widenHint(
        unusableConnections([prod], [{ id: "c-prod" }]),
        "Adding a region",
        "remove regions"
      )
    ).toBeUndefined();
  });
});

describe("whether a host connection can run a scan", () => {
  const capability = GatewayCapability.CertificateScan;
  const direct = { gatewayId: "gw-1" };
  const current = { id: "gw-1", capabilities: { [capability]: true } };
  const old = { id: "gw-1", capabilities: {} };

  it("needs a gateway or a pool", () => {
    expect(
      hostConnectionUnusableReason({}, { capability, gateways: { data: [], error: null } })
    ).toBe("No gateway");
  });

  it("flags a gateway too old to scan", () => {
    expect(
      hostConnectionUnusableReason(direct, { capability, gateways: { data: [old], error: null } })
    ).toBe("Update gateway");
    expect(
      hostConnectionUnusableReason(direct, {
        capability,
        gateways: { data: [current], error: null }
      })
    ).toBeUndefined();
  });

  it("waits while the gateways load", () => {
    expect(
      hostConnectionUnusableReason(direct, {
        capability,
        gateways: { data: undefined, error: null }
      })
    ).toBe(GATEWAY_CHECKING_REASON);
  });

  it("refuses a connection whose gateway couldn't be checked", () => {
    expect(
      hostConnectionUnusableReason(direct, {
        capability,
        gateways: { data: undefined, error: new Error("down") }
      })
    ).toBe(GATEWAY_CHECK_FAILED_REASON);
  });

  it("leaves pools to the scan, which picks a capable gateway from the pool", () => {
    expect(
      hostConnectionUnusableReason(
        { gatewayPoolId: "pool-1" },
        { capability, gateways: { data: undefined, error: new Error("down") } }
      )
    ).toBeUndefined();
  });

  it("needs no gateway for types that run on Infisical", () => {
    expect(hostConnectionUnusableReason({}, { gateways: { data: undefined, error: null } })).toBe(
      undefined
    );
  });
});
