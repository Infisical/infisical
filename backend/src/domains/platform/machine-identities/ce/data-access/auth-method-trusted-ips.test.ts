import { describe, expect, test } from "vitest";

import { IdentityAuthMethod } from "@app/db/schemas";
import { IPType } from "@app/lib/ip";

import { TTrustedIpsReaders } from "../services/dependencies";
import { AuthMethodTrustedIps } from "./auth-method-trusted-ips";

const IDENTITY_ID = "0b6f2a39-6c1e-4b8e-9a3c-1d2e3f405162";
const TRUSTED_IPS = [{ ipAddress: "10.0.0.0", prefix: 8, type: IPType.IPV4 }];

const readers = Object.fromEntries(
  Object.values(IdentityAuthMethod).map((authMethod) => [
    authMethod,
    { findTrustedIps: async () => (authMethod === IdentityAuthMethod.GCP_AUTH ? TRUSTED_IPS : null) }
  ])
) as TTrustedIpsReaders;

describe("AuthMethodTrustedIps", () => {
  test("should read the trusted IPs from the store of the token's auth method", async () => {
    // Setup
    const trustedIps = new AuthMethodTrustedIps(readers);

    // Action
    const found = await trustedIps.findTrustedIpsByAuthMethod(IDENTITY_ID, IdentityAuthMethod.GCP_AUTH);

    // Assert
    expect(found).toEqual(TRUSTED_IPS);
  });

  test("should answer no trusted IPs for an auth method with no store, as legacy did", async () => {
    // Setup
    const trustedIps = new AuthMethodTrustedIps(readers);

    // Action
    const found = await trustedIps.findTrustedIpsByAuthMethod(IDENTITY_ID, "unknown-auth" as IdentityAuthMethod);

    // Assert
    expect(found).toBeNull();
  });
});
