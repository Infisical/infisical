import { z } from "zod";

// AWS doesn't fix the size of the session token a role's signed request carries, so the headers limit leaves
// several times the usual token size. The body is always the short GetCallerIdentity form.
export const AWS_SIGNED_REQUEST_HEADERS_MAX_LENGTH = 16_384;
export const AWS_SIGNED_REQUEST_BODY_MAX_LENGTH = 1024;

// The verifier compares the method case-insensitively, so lowercase "post" stays accepted.
export const awsSignedRequestFields = {
  iamHttpRequestMethod: z
    .string()
    .trim()
    .max(8)
    .refine((method) => method.toUpperCase() === "POST", { message: "Only POST is supported" })
    .default("POST"),
  iamRequestBody: z.string().max(AWS_SIGNED_REQUEST_BODY_MAX_LENGTH),
  iamRequestHeaders: z.string().max(AWS_SIGNED_REQUEST_HEADERS_MAX_LENGTH)
};
