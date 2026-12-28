import { beforeEach, describe, expect, test, vi } from "vitest";

import { AuthenticationRefusedError } from "@app/domains/lib/errors";

import { AzureIdentityClient } from "./client";

const { jwt, requestGet } = vi.hoisted(() => ({ jwt: { decode: vi.fn(), verify: vi.fn() }, requestGet: vi.fn() }));

vi.mock("@app/lib/config/request", () => ({ request: { get: requestGet } }));
vi.mock("@app/lib/crypto", () => ({ crypto: { jwt: () => jwt } }));

const TENANT_ID = "tenant-1";
const KEYS = { keys: [{ kid: "kid-1", x5c: ["CERT"] }] };

const decodedWith = (aud: string, kid = "kid-1") => ({ header: { kid }, payload: { aud } });

beforeEach(() => {
  jwt.decode.mockReset();
  jwt.verify.mockReset();
  requestGet.mockReset();
});

describe("AzureIdentityClient.verifyToken", () => {
  test("should verify the token with the tenant's signing key, resource and issuer", async () => {
    // Setup
    jwt.decode.mockReturnValue(decodedWith("https://management.azure.com/"));
    jwt.verify.mockReturnValue({ tid: TENANT_ID, oid: "principal-1" });
    requestGet.mockResolvedValue({ data: KEYS });

    // Action
    const caller = await new AzureIdentityClient().verifyToken({
      tenantId: TENANT_ID,
      resource: "https://management.azure.com/",
      jwt: "azure-jwt"
    });

    // Assert
    expect(caller).toEqual({ tid: TENANT_ID, oid: "principal-1" });
    expect(requestGet).toHaveBeenCalledWith(`https://login.microsoftonline.com/${TENANT_ID}/discovery/keys`);
    expect(jwt.verify).toHaveBeenCalledWith(
      "azure-jwt",
      "-----BEGIN CERTIFICATE-----\nCERT\n-----END CERTIFICATE-----",
      { audience: "https://management.azure.com/", issuer: `https://sts.windows.net/${TENANT_ID}/` }
    );
  });

  test("should drop the resource's trailing slash when the token's audience has none", async () => {
    // Setup
    jwt.decode.mockReturnValue(decodedWith("https://management.azure.com&client_id=value"));
    requestGet.mockResolvedValue({ data: KEYS });

    // Action
    await new AzureIdentityClient().verifyToken({
      tenantId: TENANT_ID,
      resource: "https://management.azure.com&client_id=value/",
      jwt: "azure-jwt"
    });

    // Assert
    expect(jwt.verify).toHaveBeenCalledWith("azure-jwt", expect.any(String), {
      audience: "https://management.azure.com&client_id=value",
      issuer: `https://sts.windows.net/${TENANT_ID}/`
    });
  });

  test("should refuse a token signed by a key the tenant does not publish", async () => {
    // Setup
    jwt.decode.mockReturnValue(decodedWith("https://management.azure.com/", "kid-9"));
    requestGet.mockResolvedValue({ data: KEYS });

    // Action
    const result = new AzureIdentityClient().verifyToken({
      tenantId: TENANT_ID,
      resource: "https://management.azure.com/",
      jwt: "azure-jwt"
    });

    // Assert
    await expect(result).rejects.toBeInstanceOf(AuthenticationRefusedError);
    await expect(result).rejects.toMatchObject({ message: "Invalid signing key" });
    expect(jwt.verify).not.toHaveBeenCalled();
  });
});
