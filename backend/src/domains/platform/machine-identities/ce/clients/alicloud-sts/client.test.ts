import { AxiosError, AxiosHeaders } from "axios";
import { beforeEach, describe, expect, test, vi } from "vitest";

import { logger } from "@app/lib/logger";

import { AliCloudStsClient, getAliCloudErrorForLog } from "./client";

const { requestGet } = vi.hoisted(() => ({ requestGet: vi.fn() }));

vi.mock("@app/lib/config/request", () => ({ request: { get: requestGet } }));
vi.mock("@app/lib/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));

const SIGNED_REQUEST = {
  Action: "GetCallerIdentity",
  Format: "JSON",
  Version: "2015-04-01",
  AccessKeyId: "LTAI5tExample",
  SignatureMethod: "HMAC-SHA1",
  Timestamp: "2024-01-01T00:00:00Z",
  SignatureVersion: "1.0",
  SignatureNonce: "nonce-1",
  Signature: "signature="
};

const aliCloudError = (status: number, data: unknown) =>
  new AxiosError("Request failed", "ERR_BAD_REQUEST", undefined, undefined, {
    status,
    statusText: "",
    data,
    headers: {},
    config: { headers: new AxiosHeaders() }
  });

beforeEach(() => {
  requestGet.mockReset();
  vi.mocked(logger.error).mockReset();
});

describe("AliCloudStsClient.getCallerIdentity", () => {
  test("should replay exactly the signed parameters to STS and answer the caller's ARN", async () => {
    // Setup
    requestGet.mockResolvedValue({ data: { Arn: "acs:ram::1234567890123456:role/app" } });

    // Action
    const caller = await new AliCloudStsClient().getCallerIdentity({
      identityId: "identity-1",
      signedRequest: { ...SIGNED_REQUEST, extra: "dropped" } as typeof SIGNED_REQUEST
    });

    // Assert
    expect(caller).toEqual({ arn: "acs:ram::1234567890123456:role/app" });
    const url = new URL(requestGet.mock.calls[0][0] as string);
    expect(url.origin).toBe("https://sts.aliyuncs.com");
    expect(Object.fromEntries(url.searchParams)).toEqual(SIGNED_REQUEST);
  });

  test("should log a failed call with only loggable identifiers and rethrow it", async () => {
    // Setup
    const error = aliCloudError(400, { Code: "SignatureDoesNotMatch", Message: "AccessKeyId%3DLTAI5tExample" });
    requestGet.mockRejectedValue(error);

    // Action
    const result = new AliCloudStsClient().getCallerIdentity({
      identityId: "identity-1",
      signedRequest: SIGNED_REQUEST
    });

    // Assert
    await expect(result).rejects.toBe(error);
    expect(logger.error).toHaveBeenCalledWith(
      {
        status: 400,
        code: "ERR_BAD_REQUEST",
        aliCloudErrorCode: "SignatureDoesNotMatch",
        aliCloudRequestId: undefined
      },
      "AliCloudIdentityLogin: Failed to authenticate with Alibaba Cloud [identityId=identity-1] [status=400]"
    );
  });
});

describe("getAliCloudErrorForLog", () => {
  test("keeps status, axios code, Alibaba Cloud error code and request id", () => {
    const err = aliCloudError(404, {
      RequestId: "8A5C0A39-7E0B-5C4B-9F11-2E6B7D0D6C11",
      HostId: "sts.aliyuncs.com",
      Code: "InvalidAccessKeyId.NotFound",
      Message: "Specified access key is not found."
    });
    expect(getAliCloudErrorForLog(err)).toEqual({
      status: 404,
      code: "ERR_BAD_REQUEST",
      aliCloudErrorCode: "InvalidAccessKeyId.NotFound",
      aliCloudRequestId: "8A5C0A39-7E0B-5C4B-9F11-2E6B7D0D6C11"
    });
  });

  test("never returns the message, which embeds the signed request on SignatureDoesNotMatch", () => {
    const accessKeyId = "LTAI5tSecretAccessKeyId";
    const err = aliCloudError(400, {
      RequestId: "1D2E3F40-0000-4000-8000-000000000000",
      Code: "SignatureDoesNotMatch",
      Message: `Specified signature is not matched with our calculation. server string to sign is:GET&%2F&AccessKeyId%3D${accessKeyId}%26SignatureNonce%3Dabc`
    });
    const logged = JSON.stringify(getAliCloudErrorForLog(err));
    expect(logged).not.toContain(accessKeyId);
    expect(logged).not.toContain("SignatureNonce");
    expect(logged).toContain("SignatureDoesNotMatch");
  });

  test("drops code and request id values that are not plain identifiers", () => {
    const err = aliCloudError(400, { Code: "AccessKeyId=LTAI5t Signature=abc", RequestId: { nested: true } });
    expect(getAliCloudErrorForLog(err)).toMatchObject({ aliCloudErrorCode: undefined, aliCloudRequestId: undefined });
  });

  test("handles a non-JSON body and a missing response", () => {
    expect(getAliCloudErrorForLog(aliCloudError(502, "<html>Bad Gateway</html>")).aliCloudErrorCode).toBeUndefined();
    expect(getAliCloudErrorForLog(new AxiosError("timeout of 5000ms exceeded", "ECONNABORTED"))).toEqual({
      status: undefined,
      code: "ECONNABORTED",
      aliCloudErrorCode: undefined,
      aliCloudRequestId: undefined
    });
  });
});
