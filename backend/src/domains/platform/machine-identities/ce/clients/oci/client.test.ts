import { AxiosError, AxiosHeaders } from "axios";
import { beforeEach, describe, expect, it, test, vi } from "vitest";

import { logger } from "@app/lib/logger";

import { getOciErrorForLog, OciIdentityClient } from "./client";

const { requestGet } = vi.hoisted(() => ({ requestGet: vi.fn() }));

vi.mock("@app/lib/config/request", () => ({ request: { get: requestGet } }));
vi.mock("@app/lib/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));

const USER_OCID = "ocid1.user.oc1..aaaaaaaauser";
const HEADERS = {
  authorization: 'Signature version="1",keyId="t/u/f",signature="abc=="',
  host: "identity.us-ashburn-1.oraclecloud.com",
  date: "Mon, 01 Jan 2024 00:00:00 GMT"
};

const ociError = (status: number, data: unknown, headers: Record<string, string> = {}) =>
  new AxiosError("Request failed", "ERR_BAD_REQUEST", undefined, undefined, {
    status,
    statusText: "",
    data,
    headers,
    config: { headers: new AxiosHeaders() }
  });

beforeEach(() => {
  requestGet.mockReset();
  vi.mocked(logger.error).mockReset();
});

describe("OciIdentityClient.getUser", () => {
  test("should replay the signed GetUser request to the host it names and answer the user's tenancy and name", async () => {
    // Setup
    requestGet.mockResolvedValue({
      data: { compartmentId: "ocid1.tenancy.oc1..aaaaaaaatenancy", name: "app@example.com", email: "a@example.com" }
    });

    // Action
    const caller = await new OciIdentityClient().getUser({
      identityId: "identity-1",
      userOcid: USER_OCID,
      headers: HEADERS
    });

    // Assert
    expect(caller).toEqual({ compartmentId: "ocid1.tenancy.oc1..aaaaaaaatenancy", name: "app@example.com" });
    expect(requestGet).toHaveBeenCalledWith(`https://${HEADERS.host}/20160918/users/${USER_OCID}`, {
      headers: HEADERS
    });
  });

  test("should log a failed call with only loggable identifiers and rethrow it", async () => {
    // Setup
    const error = ociError(401, { code: "NotAuthenticated", message: USER_OCID }, { "opc-request-id": "D1B2C3" });
    requestGet.mockRejectedValue(error);

    // Action
    const result = new OciIdentityClient().getUser({ identityId: "identity-1", userOcid: USER_OCID, headers: HEADERS });

    // Assert
    await expect(result).rejects.toBe(error);
    expect(logger.error).toHaveBeenCalledWith(
      { status: 401, code: "ERR_BAD_REQUEST", ociErrorCode: "NotAuthenticated", ociRequestId: "D1B2C3" },
      "OciIdentityLogin: Failed to authenticate with Oracle Cloud [identityId=identity-1] [status=401]"
    );
  });
});

describe("getOciErrorForLog", () => {
  it("keeps status, axios code, OCI error code and opc-request-id", () => {
    const err = ociError(
      401,
      { code: "NotAuthenticated", message: "The required information to complete authentication was not provided." },
      { "opc-request-id": "D1B2C3/E4F5A6/B7C8D9" }
    );
    expect(getOciErrorForLog(err)).toEqual({
      status: 401,
      code: "ERR_BAD_REQUEST",
      ociErrorCode: "NotAuthenticated",
      ociRequestId: "D1B2C3/E4F5A6/B7C8D9"
    });
  });

  it("reads opc-request-id regardless of header-name casing", () => {
    const err = ociError(401, { code: "NotAuthenticated" }, { "Opc-Request-Id": "D1B2C3/E4F5A6/B7C8D9" });
    expect(getOciErrorForLog(err).ociRequestId).toBe("D1B2C3/E4F5A6/B7C8D9");
  });

  it("never returns the OCI message, which can echo client-supplied values", () => {
    const echoed = "ocid1.user.oc1..aaaaaaaasecretvalue";
    const logged = JSON.stringify(
      getOciErrorForLog(ociError(404, { code: "NotAuthorizedOrNotFound", message: echoed }))
    );
    expect(logged).not.toContain(echoed);
    expect(logged).not.toContain("message");
  });

  it("drops code and request id values that are not plain identifiers", () => {
    const err = ociError(
      400,
      { code: "Bad code with spaces: Authorization=Signature abc" },
      { "opc-request-id": "x".repeat(200) }
    );
    expect(getOciErrorForLog(err)).toEqual({
      status: 400,
      code: "ERR_BAD_REQUEST",
      ociErrorCode: undefined,
      ociRequestId: undefined
    });
  });

  it("handles a non-JSON body and a missing response", () => {
    expect(getOciErrorForLog(ociError(502, "<html>Bad Gateway</html>")).ociErrorCode).toBeUndefined();
    expect(getOciErrorForLog(new AxiosError("connect ECONNREFUSED", "ECONNREFUSED"))).toEqual({
      status: undefined,
      code: "ECONNREFUSED",
      ociErrorCode: undefined,
      ociRequestId: undefined
    });
  });
});
