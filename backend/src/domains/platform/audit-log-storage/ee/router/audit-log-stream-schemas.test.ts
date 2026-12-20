// Every stream read (get, list, create and update responses) goes out through its provider's sanitized schema, so
// each one has to drop or mask that provider's secret on its own.
import { describe, expect, test } from "vitest";

import { LogProvider, MASKED_CREDENTIAL_VALUE } from "../models/audit-log-stream";
import {
  SanitizedAzureProviderSchema,
  SanitizedCriblProviderSchema,
  SanitizedCustomProviderSchema,
  SanitizedDatadogProviderSchema,
  SanitizedSplunkProviderSchema,
  SanitizedSumoLogicProviderSchema
} from "./audit-log-stream-schemas";

const stored = (provider: LogProvider, credentials: Record<string, unknown>) => ({
  id: "2f1d4c3e-0b6a-4e8f-9c1d-3a5b7c9d1e2f",
  orgId: "8a7b6c5d-4e3f-4a1b-9c8d-7e6f5a4b3c2d",
  createdAt: new Date(),
  updatedAt: new Date(),
  streamMode: "batch",
  provider,
  credentials
});

const secret = "s3cr3t-value-that-must-not-leak-0123456789";

describe("audit log stream sanitized read schemas", () => {
  test("should drop the Splunk HEC token and keep the hostname and port", () => {
    // Setup
    const token = "6f1c2d3e-4b5a-4c7d-8e9f-0a1b2c3d4e5f";

    // Action
    const read = SanitizedSplunkProviderSchema.parse(
      stored(LogProvider.Splunk, { hostname: "splunk.example.com", port: 8088, token })
    );

    // Assert
    expect(read.credentials).toEqual({ hostname: "splunk.example.com", port: 8088 });
    expect(JSON.stringify(read)).not.toContain(token);
  });

  test("should drop the Azure client secret and keep the identifiers", () => {
    // Setup
    const clientSecret = "a".repeat(40);

    // Action
    const read = SanitizedAzureProviderSchema.parse(
      stored(LogProvider.Azure, {
        tenantId: "11111111-2222-4333-8444-555555555555",
        clientId: "66666666-7777-4888-9999-aaaaaaaaaaaa",
        clientSecret,
        dceUrl: "https://dce.example.com",
        dcrId: `dcr-${"0".repeat(32)}`,
        cltName: "Custom-Infisical_CL"
      })
    );

    // Assert
    expect(read.credentials).not.toHaveProperty("clientSecret");
    expect(JSON.stringify(read)).not.toContain(clientSecret);
    expect(read.credentials.tenantId).toBe("11111111-2222-4333-8444-555555555555");
  });

  test("should drop the Cribl token and keep the URL", () => {
    // Action
    const read = SanitizedCriblProviderSchema.parse(
      stored(LogProvider.Cribl, { url: "https://cribl.example.com/ingest", token: secret })
    );

    // Assert
    expect(read.credentials).toEqual({ url: "https://cribl.example.com/ingest" });
    expect(JSON.stringify(read)).not.toContain(secret);
  });

  test("should mask the Sumo Logic token and keep the URL", () => {
    // Action
    const read = SanitizedSumoLogicProviderSchema.parse(
      stored(LogProvider.SumoLogic, { url: "https://sumo.example.com/receiver", token: secret })
    );

    // Assert
    expect(read.credentials).toEqual({ url: "https://sumo.example.com/receiver", token: MASKED_CREDENTIAL_VALUE });
  });

  test("should drop the Datadog API key and keep the URL", () => {
    // Setup
    const token = "0123456789abcdef0123456789abcdef";

    // Action
    const read = SanitizedDatadogProviderSchema.parse(
      stored(LogProvider.Datadog, { url: "https://http-intake.logs.datadoghq.com", token })
    );

    // Assert
    expect(read.credentials).toEqual({ url: "https://http-intake.logs.datadoghq.com" });
    expect(JSON.stringify(read)).not.toContain(token);
  });

  test("should keep custom header keys and mask every value", () => {
    // Action
    const read = SanitizedCustomProviderSchema.parse(
      stored(LogProvider.Custom, {
        url: "https://hooks.example.com/infisical",
        headers: [
          { key: "Authorization", value: `Bearer ${secret}` },
          { key: "X-Api-Key", value: secret }
        ]
      })
    );

    // Assert
    expect(read.credentials.headers).toEqual([
      { key: "Authorization", value: MASKED_CREDENTIAL_VALUE },
      { key: "X-Api-Key", value: MASKED_CREDENTIAL_VALUE }
    ]);
    expect(JSON.stringify(read)).not.toContain(secret);
  });

  test("should keep the PAM session activity filter in every read", () => {
    // Setup
    const filters = { products: ["pam"], pamSessionActivity: { includeOutput: true } };

    // Action
    const read = SanitizedCriblProviderSchema.parse({
      ...stored(LogProvider.Cribl, { url: "https://cribl.example.com/ingest", token: secret }),
      filters
    });

    // Assert
    expect(read.filters).toEqual(filters);
  });
});
