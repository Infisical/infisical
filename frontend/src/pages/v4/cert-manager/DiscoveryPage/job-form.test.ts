import { AxiosError, AxiosHeaders, type AxiosResponse } from "axios";
import { describe, expect, it } from "vitest";

import { GatewayCapability } from "@app/hooks/api/gateways-v2/types";

import {
  gatewayNote,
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

const capability = GatewayCapability.CertificateScan;
const current = { id: "gw-1", capabilities: { [capability]: true } };
const old = { id: "gw-1", capabilities: {} };
const forbidden = new AxiosError("Forbidden", "ERR_BAD_REQUEST", undefined, undefined, {
  status: 403,
  statusText: "",
  data: {},
  headers: {},
  config: { headers: new AxiosHeaders() }
} as AxiosResponse);

describe("whether a host connection can be picked", () => {
  const direct = { gatewayId: "gw-1" };
  const pooled = { gatewayPoolId: "pool-1" };

  it.each([
    ["gateways that haven't loaded", undefined, undefined],
    ["a gateway that can scan", [current], undefined],
    ["a gateway too old to scan", [old], "Update gateway"],
    ["a gateway missing from the loaded list", [{ ...old, id: "gw-2" }], undefined]
  ])("with %s", (_, gateways, reason) => {
    expect(hostConnectionUnusableReason(direct, { capability, gateways })).toBe(reason);
  });

  it.each([
    ["not loaded", undefined],
    ["loaded", [old]]
  ])("leaves a pool to the scan and refuses no gateway when the list is %s", (_, gateways) => {
    expect(hostConnectionUnusableReason(pooled, { capability, gateways })).toBeUndefined();
    expect(hostConnectionUnusableReason({}, { capability, gateways })).toBe("No gateway");
  });

  it("needs no gateway for types that run on Infisical", () => {
    expect(hostConnectionUnusableReason({}, { gateways: undefined })).toBeUndefined();
  });
});

describe("the note about a connection's gateway", () => {
  const direct = { id: "c-1", name: "prod-ssh", gatewayId: "gw-1" };
  const pooled = { id: "c-2", name: "pool-ssh", gatewayPoolId: "pool-1" };
  const note = (
    gateways: Parameters<typeof gatewayNote>[1]["gateways"],
    connections: Parameters<typeof gatewayNote>[0] = [direct],
    selectedIds: string[] = []
  ) => gatewayNote(connections, { capability, gateways, selectedIds });

  it("says nothing while the gateways load or once they loaded", () => {
    expect(note({ data: undefined, error: null })).toBeUndefined();
    expect(note({ data: [current], error: null }, [direct], ["c-1"])).toBeUndefined();
    expect(note({ data: [old], error: null })).toBeUndefined();
  });

  it("warns without suggesting a retry when the user may not list gateways", () => {
    const text = note({ data: undefined, error: forbidden });
    expect(text).toContain("don't have permission to view gateways");
    expect(text).toContain("too old");
    expect(text).not.toMatch(/try again/i);
  });

  it("warns and suggests a retry for any other failure", () => {
    const text = note({ data: undefined, error: new AxiosError("Network Error") });
    expect(text).toContain("Couldn't check your gateways");
    expect(text).toContain("too old");
    expect(text).toMatch(/try again/i);
  });

  it("keeps using the loaded list when a later refresh fails", () => {
    expect(note({ data: [current], error: forbidden }, [direct], ["c-1"])).toBeUndefined();
  });

  it("says nothing when no connection has its own gateway", () => {
    expect(note({ data: undefined, error: forbidden }, [pooled])).toBeUndefined();
  });

  it("names a selected connection whose gateway turns out to be too old", () => {
    const text = note({ data: [old], error: null }, [direct, pooled], ["c-1", "c-2"]);
    expect(text).toContain("prod-ssh");
    expect(text).not.toContain("pool-ssh");
  });
});
