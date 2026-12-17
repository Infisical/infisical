import { describe, expect, test } from "vitest";

import { AccessTokenPolicy } from "./access-token-policy";
import { AzureAuth } from "./azure-auth";

const policy = AccessTokenPolicy.create({
  accessTokenTTL: 3600,
  accessTokenMaxTTL: 7200,
  accessTokenNumUsesLimit: 0,
  accessTokenPeriod: 0,
  accessTokenTrustedIps: []
});

const azureAuthWith = (allowedServicePrincipalIds: string) =>
  AzureAuth.create({
    identityId: "identity-1",
    policy,
    tenantId: "tenant-1",
    resource: "https://management.azure.com/",
    allowedServicePrincipalIds
  });

describe("AzureAuth.findCallerRefusal", () => {
  test("should allow a principal on the list, ignoring spaces around entries", () => {
    expect(azureAuthWith("principal-0, principal-1").findCallerRefusal({ tid: "tenant-1", oid: "principal-1" })).toBe(
      null
    );
  });

  test("should allow any principal of the tenant when the list is empty", () => {
    expect(azureAuthWith("").findCallerRefusal({ tid: "tenant-1", oid: "anyone" })).toBe(null);
  });

  test("should refuse a token from another tenant before checking the principal", () => {
    expect(azureAuthWith("").findCallerRefusal({ tid: "tenant-2", oid: "principal-1" })).toEqual({
      reasonCode: "tenant_id_mismatch",
      message: "Tenant ID mismatch"
    });
  });

  test("should refuse a principal not on the list, naming it", () => {
    expect(azureAuthWith("principal-1").findCallerRefusal({ tid: "tenant-1", oid: "principal-9" })).toEqual({
      reasonCode: "service_principal_not_allowed",
      message: "Service principal 'principal-9' not allowed"
    });
  });
});

describe("AzureAuth.update", () => {
  test("should keep a setting left out and write the policy", () => {
    // Setup
    const azureAuth = azureAuthWith("principal-1");
    const newPolicy = AccessTokenPolicy.create({ ...policy.toJSON(), accessTokenTTL: 1800 });

    // Action
    azureAuth.update({ resource: "https://vault.azure.net" }, newPolicy);

    // Assert
    expect(azureAuth.toJSON()).toMatchObject({
      tenantId: "tenant-1",
      resource: "https://vault.azure.net",
      allowedServicePrincipalIds: "principal-1",
      accessTokenTTL: 1800
    });
  });
});
