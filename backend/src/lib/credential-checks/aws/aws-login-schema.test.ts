import { z } from "zod";

import {
  AWS_SIGNED_REQUEST_BODY_MAX_LENGTH,
  AWS_SIGNED_REQUEST_HEADERS_MAX_LENGTH,
  awsSignedRequestFields
} from "./aws-login-schema";

const schema = z.object(awsSignedRequestFields);

const signedRequest = {
  iamRequestBody: Buffer.from("Action=GetCallerIdentity&Version=2011-06-15").toString("base64"),
  iamRequestHeaders: Buffer.from(JSON.stringify({ Host: "sts.amazonaws.com" })).toString("base64")
};

describe("awsSignedRequestFields", () => {
  test("should default the method to POST", () => {
    // Action
    const result = schema.parse(signedRequest);

    // Assert
    expect(result.iamHttpRequestMethod).toBe("POST");
  });

  test.each(["POST", "post", " Post "])("should accept method %j", (iamHttpRequestMethod) => {
    // Action
    const result = schema.safeParse({ ...signedRequest, iamHttpRequestMethod });

    // Assert
    expect(result.success).toBe(true);
  });

  test.each(["GET", "PUT", "", "POSTPOSTPOST"])("should refuse method %j", (iamHttpRequestMethod) => {
    // Action
    const result = schema.safeParse({ ...signedRequest, iamHttpRequestMethod });

    // Assert
    expect(result.success).toBe(false);
  });

  test("should accept headers carrying a large session token", () => {
    // Setup
    const headers = { Host: "sts.amazonaws.com", "X-Amz-Security-Token": "a".repeat(8000) };

    // Action
    const result = schema.safeParse({
      ...signedRequest,
      iamRequestHeaders: Buffer.from(JSON.stringify(headers)).toString("base64")
    });

    // Assert
    expect(result.success).toBe(true);
  });

  test("should refuse headers over the limit before they are decoded", () => {
    // Action
    const result = schema.safeParse({
      ...signedRequest,
      iamRequestHeaders: "a".repeat(AWS_SIGNED_REQUEST_HEADERS_MAX_LENGTH + 1)
    });

    // Assert
    expect(result.success).toBe(false);
  });

  test("should refuse a body over the limit before it is decoded", () => {
    // Action
    const result = schema.safeParse({
      ...signedRequest,
      iamRequestBody: "a".repeat(AWS_SIGNED_REQUEST_BODY_MAX_LENGTH + 1)
    });

    // Assert
    expect(result.success).toBe(false);
  });
});
