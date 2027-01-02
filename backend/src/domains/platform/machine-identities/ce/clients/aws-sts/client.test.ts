import { beforeEach, describe, expect, test, vi } from "vitest";

import { AwsStsClient } from "./client";

const { request, config } = vi.hoisted(() => ({
  request: vi.fn(),
  config: {} as {
    AWS_ENDPOINT_URL?: string;
    AWS_ENDPOINT_URL_STS?: string;
    AWS_IGNORE_CONFIGURED_ENDPOINT_URLS?: boolean;
  }
}));

vi.mock("@app/lib/config/env", () => ({ getConfig: () => config }));

vi.mock("@app/lib/config/request", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@app/lib/config/request")>()),
  request
}));

const ACCOUNT_ID = "123456789012";
const AUTHORIZATION = "AWS4-HMAC-SHA256 Credential=AKIA/20260101/us-east-1/sts/aws4_request, SignedHeaders=host";
const base64 = (value: string) => Buffer.from(value).toString("base64");

const stsAnswer = (arn: string) => ({
  data: { GetCallerIdentityResponse: { GetCallerIdentityResult: { Account: ACCOUNT_ID, Arn: arn, UserId: "AIDA" } } }
});

const signedFor = (host: string) => ({
  iamHttpRequestMethod: "POST",
  iamRequestBody: base64("Action=GetCallerIdentity&Version=2011-06-15"),
  iamRequestHeaders: base64(JSON.stringify({ Authorization: AUTHORIZATION, Host: host }))
});

beforeEach(() => {
  request.mockReset();
  delete config.AWS_ENDPOINT_URL;
  delete config.AWS_ENDPOINT_URL_STS;
  delete config.AWS_IGNORE_CONFIGURED_ENDPOINT_URLS;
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

describe("AwsStsClient.getCallerIdentity with an operator-set endpoint", () => {
  test("should replay to AWS_ENDPOINT_URL with the signed AWS host as Host", async () => {
    // Setup
    config.AWS_ENDPOINT_URL = "http://localstack:4566";
    request.mockResolvedValue(stsAnswer(`arn:aws:iam::${ACCOUNT_ID}:user/app`));

    // Action
    await new AwsStsClient().getCallerIdentity(signedFor("sts.us-east-1.amazonaws.com"));

    // Assert
    expect(request).toHaveBeenCalledWith({
      method: "POST",
      url: "http://localstack:4566",
      headers: { authorization: AUTHORIZATION, host: "sts.us-east-1.amazonaws.com" },
      data: "Action=GetCallerIdentity&Version=2011-06-15"
    });
  });

  test("should prefer AWS_ENDPOINT_URL_STS over AWS_ENDPOINT_URL", async () => {
    // Setup
    config.AWS_ENDPOINT_URL = "http://global:4566";
    config.AWS_ENDPOINT_URL_STS = "http://sts-only:4566";
    request.mockResolvedValue(stsAnswer(`arn:aws:iam::${ACCOUNT_ID}:user/app`));

    // Action
    await new AwsStsClient().getCallerIdentity(signedFor("sts.us-east-1.amazonaws.com"));

    // Assert
    expect(request).toHaveBeenCalledWith(expect.objectContaining({ url: "http://sts-only:4566" }));
  });

  test("should still refuse a request that was not signed for an AWS STS host", async () => {
    // Setup
    config.AWS_ENDPOINT_URL = "http://localstack:4566";

    // Action
    const result = new AwsStsClient().getCallerIdentity(signedFor("localhost.localstack.cloud:4566"));

    // Assert
    await expect(result).rejects.toThrow("Signed STS request has an invalid host header");
    expect(request).not.toHaveBeenCalled();
  });

  test("should go back to AWS when AWS_IGNORE_CONFIGURED_ENDPOINT_URLS is set", async () => {
    // Setup
    config.AWS_ENDPOINT_URL = "http://localstack:4566";
    config.AWS_IGNORE_CONFIGURED_ENDPOINT_URLS = true;
    request.mockResolvedValue(stsAnswer(`arn:aws:iam::${ACCOUNT_ID}:user/app`));

    // Action
    await new AwsStsClient().getCallerIdentity(signedFor("sts.us-east-1.amazonaws.com"));

    // Assert
    expect(request).toHaveBeenCalledWith(expect.objectContaining({ url: "https://sts.us-east-1.amazonaws.com" }));
  });
});
