import { beforeEach, describe, expect, test, vi } from "vitest";

import { AwsStsClient } from "./client";

const { request } = vi.hoisted(() => ({ request: vi.fn() }));

vi.mock("@app/lib/config/request", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@app/lib/config/request")>()),
  request
}));

const ACCOUNT_ID = "123456789012";
const AUTHORIZATION = "AWS4-HMAC-SHA256 Credential=AKIA/20260101/us-east-1/sts/aws4_request, SignedHeaders=host";
const base64 = (value: string) => Buffer.from(value).toString("base64");

beforeEach(() => {
  request.mockReset();
});

describe("AwsStsClient.getCallerIdentity", () => {
  test("should replay only a POST to the regional STS endpoint with the signature headers", async () => {
    // Setup
    request.mockResolvedValue({
      data: {
        GetCallerIdentityResponse: {
          GetCallerIdentityResult: {
            Account: ACCOUNT_ID,
            Arn: `arn:aws:sts::${ACCOUNT_ID}:assumed-role/app-role/session`,
            UserId: "AROA"
          }
        }
      }
    });

    // Action
    const caller = await new AwsStsClient().getCallerIdentity({
      iamHttpRequestMethod: "POST",
      iamRequestBody: base64("Action=GetCallerIdentity&Version=2011-06-15"),
      iamRequestHeaders: base64(JSON.stringify({ Authorization: AUTHORIZATION }))
    });

    // Assert
    expect(caller).toEqual({
      accountId: ACCOUNT_ID,
      arn: `arn:aws:sts::${ACCOUNT_ID}:assumed-role/app-role/session`,
      userId: "AROA"
    });
    expect(request).toHaveBeenCalledWith({
      method: "POST",
      url: "https://sts.us-east-1.amazonaws.com",
      headers: { authorization: AUTHORIZATION },
      data: "Action=GetCallerIdentity&Version=2011-06-15"
    });
  });

  test("should refuse a crafted request before contacting AWS", async () => {
    // Setup
    const headers = {
      Authorization: "AWS4-HMAC-SHA256 Credential=x/x/s3/x/aws4_request",
      authorization: null,
      Host: "attacker-bucket.s3.amazonaws.com",
      "Content-Length": "0"
    };

    // Action
    const result = new AwsStsClient().getCallerIdentity({
      iamHttpRequestMethod: "GET",
      iamRequestBody: base64("GET /caller.json HTTP/1.1\r\nX-Swallow: "),
      iamRequestHeaders: base64(JSON.stringify(headers))
    });

    // Assert
    await expect(result).rejects.toThrow("Signed STS request must be a POST of Action=GetCallerIdentity");
    expect(request).not.toHaveBeenCalled();
  });
});
