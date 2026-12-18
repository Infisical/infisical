import { AuthenticationRefusedError } from "@app/domains/lib/errors";
import { request } from "@app/lib/config/request";

import { AwsStsClient } from "./client";

vi.mock("@app/lib/config/request", () => ({ request: vi.fn() }));

const { config } = vi.hoisted(() => ({
  config: {} as {
    AWS_ENDPOINT_URL?: string;
    AWS_ENDPOINT_URL_STS?: string;
    AWS_IGNORE_CONFIGURED_ENDPOINT_URLS?: boolean;
  }
}));

vi.mock("@app/lib/config/env", () => ({ getConfig: () => config }));

vi.mock("@app/lib/logger", () => ({
  logger: { info: vi.fn(), error: vi.fn(), warn: vi.fn(), debug: vi.fn() }
}));

const errorContext = { resourceId: "gw-1", orgId: "org-1", resourceName: "gateway-one" };

const base64 = (value: string) => Buffer.from(value).toString("base64");

const signedInput = ({
  method = "POST",
  body = "Action=GetCallerIdentity&Version=2011-06-15",
  headers = {
    Authorization:
      "AWS4-HMAC-SHA256 Credential=AKIDEXAMPLE/20240101/us-east-1/sts/aws4_request, SignedHeaders=host, Signature=abc",
    Host: "sts.us-east-1.amazonaws.com"
  } as Record<string, unknown>
} = {}) => ({
  iamHttpRequestMethod: method,
  iamRequestBody: base64(body),
  iamRequestHeaders: base64(JSON.stringify(headers)),
  errorContext
});

const stsAnswer = {
  data: {
    GetCallerIdentityResponse: {
      GetCallerIdentityResult: {
        Account: "123456789012",
        Arn: "arn:aws:iam::123456789012:role/gateway",
        UserId: "AIDAEXAMPLE"
      },
      ResponseMetadata: { RequestId: "req-1" }
    }
  }
};

const refusalOf = async (promise: Promise<unknown>) => {
  try {
    await promise;
  } catch (err) {
    return err as AuthenticationRefusedError;
  }
  throw new Error("expected a refusal");
};

beforeEach(() => {
  vi.mocked(request).mockReset();
  delete config.AWS_ENDPOINT_URL;
  delete config.AWS_ENDPOINT_URL_STS;
  delete config.AWS_IGNORE_CONFIGURED_ENDPOINT_URLS;
});

describe("AwsStsClient.getCallerIdentity", () => {
  test("should replay the signed request to the regional STS host and return the caller", async () => {
    // Setup
    vi.mocked(request).mockResolvedValue(stsAnswer as never);
    const client = new AwsStsClient();

    // Action
    const caller = await client.getCallerIdentity(signedInput());

    // Assert
    expect(caller).toEqual({ account: "123456789012", arn: "arn:aws:iam::123456789012:role/gateway" });
    expect(request).toHaveBeenCalledWith(
      expect.objectContaining({
        method: "POST",
        url: "https://sts.us-east-1.amazonaws.com",
        data: "Action=GetCallerIdentity&Version=2011-06-15"
      })
    );
  });

  test("should refuse a request that is not GetCallerIdentity with the parser's message", async () => {
    // Setup
    const client = new AwsStsClient();

    // Action
    const err = await refusalOf(client.getCallerIdentity(signedInput({ body: "Action=AssumeRole" })));

    // Assert
    expect(err).toBeInstanceOf(AuthenticationRefusedError);
    expect(err.message).toBe("Signed STS request must be a POST of Action=GetCallerIdentity");
    expect(err.details).toEqual({ reasonCode: "malformed_request", ...errorContext });
    expect(request).not.toHaveBeenCalled();
  });

  test("should refuse headers that are not base64 JSON", async () => {
    // Setup
    const client = new AwsStsClient();

    // Action
    const err = await refusalOf(client.getCallerIdentity({ ...signedInput(), iamRequestHeaders: base64("not json") }));

    // Assert
    expect(err).toBeInstanceOf(AuthenticationRefusedError);
    expect(err.message).toBe("Signed STS request headers must be base64-encoded JSON");
    expect(err.details).toMatchObject({ reasonCode: "malformed_request", resourceId: "gw-1" });
  });

  test("should refuse a host that is not an STS endpoint", async () => {
    // Setup
    const client = new AwsStsClient();

    // Action
    const err = await refusalOf(
      client.getCallerIdentity(
        signedInput({
          headers: {
            Authorization: "AWS4-HMAC-SHA256 Credential=AKIDEXAMPLE/20240101/us-east-1/sts/aws4_request",
            Host: "attacker.example.com"
          }
        })
      )
    );

    // Assert
    expect(err.message).toBe("Signed STS request has an invalid host header");
    expect(request).not.toHaveBeenCalled();
  });

  test("should refuse as sts_request_failed when STS rejects the signature", async () => {
    // Setup
    vi.mocked(request).mockRejectedValue(new Error("Request failed with status code 403"));
    const client = new AwsStsClient();

    // Action
    const err = await refusalOf(client.getCallerIdentity(signedInput()));

    // Assert
    expect(err).toBeInstanceOf(AuthenticationRefusedError);
    expect(err.message).toBe("STS verification failed");
    expect(err.details).toEqual({ reasonCode: "sts_request_failed", ...errorContext });
  });
});

describe("AwsStsClient.getCallerIdentity with an operator-set endpoint", () => {
  test("should replay to AWS_ENDPOINT_URL_STS, over AWS_ENDPOINT_URL, with the signed AWS host as Host", async () => {
    // Setup
    config.AWS_ENDPOINT_URL = "http://global:4566";
    config.AWS_ENDPOINT_URL_STS = "http://localstack:4566";
    vi.mocked(request).mockResolvedValue(stsAnswer as never);
    const client = new AwsStsClient();

    // Action
    const caller = await client.getCallerIdentity(signedInput());

    // Assert
    expect(caller).toEqual({ account: "123456789012", arn: "arn:aws:iam::123456789012:role/gateway" });
    expect(request).toHaveBeenCalledWith({
      method: "POST",
      url: "http://localstack:4566",
      headers: {
        authorization:
          "AWS4-HMAC-SHA256 Credential=AKIDEXAMPLE/20240101/us-east-1/sts/aws4_request, SignedHeaders=host, Signature=abc",
        host: "sts.us-east-1.amazonaws.com"
      },
      data: "Action=GetCallerIdentity&Version=2011-06-15"
    });
  });

  test("should still refuse a request that was not signed for an AWS STS host", async () => {
    // Setup
    config.AWS_ENDPOINT_URL = "http://localstack:4566";
    const client = new AwsStsClient();

    // Action
    const err = await refusalOf(
      client.getCallerIdentity(
        signedInput({
          headers: {
            Authorization: "AWS4-HMAC-SHA256 Credential=AKIDEXAMPLE/20240101/us-east-1/sts/aws4_request",
            Host: "localhost.localstack.cloud:4566"
          }
        })
      )
    );

    // Assert
    expect(err.message).toBe("Signed STS request has an invalid host header");
    expect(request).not.toHaveBeenCalled();
  });

  test("should go back to AWS when AWS_IGNORE_CONFIGURED_ENDPOINT_URLS is set", async () => {
    // Setup
    config.AWS_ENDPOINT_URL = "http://localstack:4566";
    config.AWS_IGNORE_CONFIGURED_ENDPOINT_URLS = true;
    vi.mocked(request).mockResolvedValue(stsAnswer as never);
    const client = new AwsStsClient();

    // Action
    await client.getCallerIdentity(signedInput());

    // Assert
    expect(request).toHaveBeenCalledWith(expect.objectContaining({ url: "https://sts.us-east-1.amazonaws.com" }));
  });
});
