import { AuthenticationRefusedError } from "@app/domains/lib/errors";
import { request } from "@app/lib/config/request";

import { AwsStsClient } from "./client";

vi.mock("@app/lib/config/request", () => ({ request: vi.fn() }));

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
