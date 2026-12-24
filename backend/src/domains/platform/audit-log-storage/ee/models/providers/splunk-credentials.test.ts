import { describe, expect, test } from "vitest";

import { SplunkCredentialsSchema } from "./splunk-credentials";

const parsePort = (port: unknown) =>
  SplunkCredentialsSchema.safeParse({
    hostname: "hec.example.com",
    port,
    token: "6f1a3c52-8f2b-4a1d-9a5e-6c2b7d8e9f01"
  });

describe("SplunkCredentialsSchema.port", () => {
  test.each([[1], [443], [8088], [8089], [65535]])("should accept %o", (port) => {
    expect(parsePort(port).success).toBe(true);
  });

  // Streams created before the port existed have no port in their stored credentials, and the client resolves that
  // to 8088.
  test("should accept an absent port", () => {
    expect(parsePort(undefined).success).toBe(true);
  });

  // The port arrives as JSON, so a quoted number must be rejected rather than coerced.
  test.each([["8088"], [null], [0], [-1], [65536], [8088.5], [true]])("should reject %o", (port) => {
    expect(parsePort(port).success).toBe(false);
  });
});
