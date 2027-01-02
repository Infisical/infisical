import { beforeEach, describe, expect, test, vi } from "vitest";

import { resolveStsEndpointOverride, withStsEndpointOverride } from "./endpoint";

const { config } = vi.hoisted(() => ({
  config: {} as {
    AWS_ENDPOINT_URL?: string;
    AWS_ENDPOINT_URL_STS?: string;
    AWS_IGNORE_CONFIGURED_ENDPOINT_URLS?: boolean;
  }
}));

vi.mock("@app/lib/config/env", () => ({ getConfig: () => config }));

describe("resolveStsEndpointOverride", () => {
  test("is unset by default", () => {
    expect(resolveStsEndpointOverride({})).toBeUndefined();
  });

  test("uses AWS_ENDPOINT_URL when set", () => {
    expect(resolveStsEndpointOverride({ AWS_ENDPOINT_URL: "http://localstack:4566" })).toBe("http://localstack:4566");
  });

  test("prefers AWS_ENDPOINT_URL_STS over AWS_ENDPOINT_URL", () => {
    expect(
      resolveStsEndpointOverride({
        AWS_ENDPOINT_URL: "http://global:4566",
        AWS_ENDPOINT_URL_STS: "http://sts-only:4566"
      })
    ).toBe("http://sts-only:4566");
  });

  test("AWS_IGNORE_CONFIGURED_ENDPOINT_URLS disables the overrides", () => {
    expect(
      resolveStsEndpointOverride({
        AWS_ENDPOINT_URL: "http://localstack:4566",
        AWS_ENDPOINT_URL_STS: "http://sts-only:4566",
        AWS_IGNORE_CONFIGURED_ENDPOINT_URLS: true
      })
    ).toBeUndefined();
  });
});

describe("withStsEndpointOverride", () => {
  const signedRequest = {
    url: "https://sts.eu-west-1.amazonaws.com",
    headers: { authorization: "AWS4-HMAC-SHA256 Credential=AKIA/20260101/eu-west-1/sts/aws4_request" },
    body: "Action=GetCallerIdentity&Version=2011-06-15"
  };

  beforeEach(() => {
    delete config.AWS_ENDPOINT_URL;
    delete config.AWS_ENDPOINT_URL_STS;
    delete config.AWS_IGNORE_CONFIGURED_ENDPOINT_URLS;
  });

  test("returns the request as it is when no endpoint is set", () => {
    expect(withStsEndpointOverride(signedRequest)).toBe(signedRequest);
  });

  test("targets the operator's endpoint and keeps the signed AWS host as the Host header", () => {
    config.AWS_ENDPOINT_URL_STS = "https://vpce-0abc.sts.eu-west-1.vpce.amazonaws.com";

    expect(withStsEndpointOverride(signedRequest)).toEqual({
      url: "https://vpce-0abc.sts.eu-west-1.vpce.amazonaws.com",
      headers: { ...signedRequest.headers, host: "sts.eu-west-1.amazonaws.com" },
      body: signedRequest.body
    });
  });

  test("returns the request as it is when AWS_IGNORE_CONFIGURED_ENDPOINT_URLS is set", () => {
    config.AWS_ENDPOINT_URL = "http://localstack:4566";
    config.AWS_IGNORE_CONFIGURED_ENDPOINT_URLS = true;

    expect(withStsEndpointOverride(signedRequest)).toBe(signedRequest);
  });
});
