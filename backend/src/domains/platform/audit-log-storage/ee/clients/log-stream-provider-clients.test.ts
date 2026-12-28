import { beforeEach, describe, expect, test, vi } from "vitest";

import { RuleViolationError } from "@app/domains/lib/errors";

import type { TStreamEventPayload } from "../../ce/services/dependencies";
import { LogProvider, MASKED_CREDENTIAL_VALUE } from "../models/audit-log-stream";
import type { TLogStreamCredentials } from "../services/dependencies";
import { createLogStreamProviderClients } from "./log-stream-provider-clients";

type TSent = { url: string; body: unknown; headers: Record<string, unknown>; timeout?: number };

const { sent, allowPrivateIpsSent } = vi.hoisted(() => ({ sent: [] as TSent[], allowPrivateIpsSent: [] as unknown[] }));

vi.mock("@app/lib/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));

// safeRequest's URL validation resolves DNS, so it is stubbed; the request still goes through the axios instance below.
vi.mock("@app/lib/validator", () => ({
  safeRequest: {
    post: async (url: string, data: unknown, options: Record<string, unknown> = {}) => {
      const { allowPrivateIps, ...axiosOpts } = options;
      allowPrivateIpsSent.push(allowPrivateIps);
      const { request } = await import("@app/lib/config/request");
      return request.request({ ...axiosOpts, method: "POST", url, data });
    }
  }
}));

// Records what goes on the wire. A URL containing "refuse" answers 500, and the Azure token endpoint answers a token.
vi.mock("@app/lib/config/request", async (importOriginal) => {
  const { default: axios, AxiosError } = await vi.importActual<typeof import("axios")>("axios");
  return {
    ...(await importOriginal<typeof import("@app/lib/config/request")>()),
    request: axios.create({
      adapter: async (config) => {
        const url = String(config.url);
        if (url.includes("login.microsoftonline.com")) {
          return { data: { access_token: "azure-token" }, status: 200, statusText: "OK", headers: {}, config };
        }
        sent.push({ url, body: config.data, headers: { ...config.headers }, timeout: config.timeout });
        if (url.includes("refuse")) {
          const response = { data: {}, status: 500, statusText: "Error", headers: {}, config };
          throw new AxiosError("Request failed with status code 500", "ERR_BAD_RESPONSE", config, null, response);
        }
        return { data: {}, status: 200, statusText: "OK", headers: {}, config };
      }
    })
  };
});

const clients = createLogStreamProviderClients({
  allowInternalIp: false,
  siteUrl: "https://app.infisical.com",
  nodeEnv: "production"
});

const AZURE = {
  tenantId: "11111111-2222-4333-8444-555555555555",
  clientId: "66666666-7777-4888-9999-aaaaaaaaaaaa",
  clientSecret: "a".repeat(40),
  dceUrl: "https://dce.example.com",
  dcrId: `dcr-${"0".repeat(32)}`,
  cltName: "Infisical"
};
const CRIBL = { url: "https://cribl.example.com/ingest", token: "cribl-token-0123456789" };
const CUSTOM = { url: "https://hooks.example.com/infisical", headers: [{ key: "X-Api-Key", value: "secret" }] };
const DATADOG = {
  url: "https://http-intake.logs.datadoghq.com/api/v2/logs",
  token: "0123456789abcdef0123456789abcdef"
};
const SPLUNK = { hostname: "hec.example.com", token: "6f1c2d3e-4b5a-4c7d-8e9f-0a1b2c3d4e5f" };
const SUMO_LOGIC = { url: "https://sumo.example.com/receiver/v1/http/abc", token: "sumo-token" };

const CREDENTIALS: Record<LogProvider, Record<string, unknown>> = {
  [LogProvider.Azure]: AZURE,
  [LogProvider.Cribl]: CRIBL,
  [LogProvider.Custom]: CUSTOM,
  [LogProvider.Datadog]: DATADOG,
  [LogProvider.Splunk]: SPLUNK,
  [LogProvider.SumoLogic]: SUMO_LOGIC
};

const restoreMaskedValues = (
  provider: LogProvider,
  credentials: TLogStreamCredentials,
  readStored: () => Promise<TLogStreamCredentials>
) => {
  const client = clients[provider];
  if (!client.restoreMaskedValues) throw new Error(`The ${provider} client restores no masked values`);
  return client.restoreMaskedValues(credentials, readStored);
};

const refusing = (provider: LogProvider) => {
  if (provider === LogProvider.Splunk) return { ...SPLUNK, hostname: "refuse.example.com" };
  if (provider === LogProvider.Azure) return { ...AZURE, dceUrl: "https://refuse.example.com" };
  return { ...CREDENTIALS[provider], url: "https://refuse.example.com/ingest" };
};

const EVENTS: TStreamEventPayload[] = [
  { id: "log-1", createdAt: "2026-06-11T22:07:30.732Z", eventType: "get-secrets" },
  { id: "log-2", createdAt: "2026-06-11T22:07:31.732Z", eventType: "get-secrets" }
];

beforeEach(() => {
  sent.length = 0;
  allowPrivateIpsSent.length = 0;
});

describe("log stream provider clients internal addresses", () => {
  test.each(Object.values(LogProvider).flatMap((provider) => [false, true].map((allow) => [provider, allow] as const)))(
    "should send %s requests allowing internal addresses only when the instance does (%s)",
    async (provider, allowInternalIp) => {
      // Setup
      const configured = createLogStreamProviderClients({
        allowInternalIp,
        siteUrl: "https://app.infisical.com",
        nodeEnv: "production"
      });

      // Action
      await configured[provider].validateCredentials(CREDENTIALS[provider]);
      await configured[provider].sendBatch(CREDENTIALS[provider], EVENTS);

      // Assert
      expect(allowPrivateIpsSent).toEqual([allowInternalIp, allowInternalIp]);
    }
  );
});

describe("log stream provider clients validateCredentials", () => {
  test.each([
    [LogProvider.Azure, "Azure"],
    [LogProvider.Cribl, "Cribl"],
    [LogProvider.Custom, "upstream source"],
    [LogProvider.Datadog, "Datadog"],
    [LogProvider.Splunk, "Splunk"],
    [LogProvider.SumoLogic, "Sumo Logic"]
  ])("should refuse %s credentials the destination refuses, naming %s", async (provider, destinationName) => {
    // Action
    const error = await clients[provider].validateCredentials(refusing(provider)).catch((caught: Error) => caught);

    // Assert
    expect(error).toBeInstanceOf(RuleViolationError);
    expect((error as Error).message).toBe(
      `Failed to connect with ${destinationName}: Request failed with status code 500`
    );
  });

  test.each(Object.values(LogProvider))(
    "should answer the %s credentials after one test send within 5 seconds",
    async (provider) => {
      // Action
      const validated = await clients[provider].validateCredentials(CREDENTIALS[provider]);

      // Assert
      expect(validated).toEqual(CREDENTIALS[provider]);
      expect(sent.map((entry) => entry.timeout)).toEqual([5000]);
    }
  );
});

describe("log stream provider clients sendBatch", () => {
  test.each(Object.values(LogProvider))("should send nothing for an empty %s batch", async (provider) => {
    // Action
    await clients[provider].sendBatch(CREDENTIALS[provider], []);

    // Assert
    expect(sent).toHaveLength(0);
  });

  test("should send an Azure batch to its data collection rule stamped with each event's time", async () => {
    // Action
    await clients[LogProvider.Azure].sendBatch(AZURE, EVENTS);

    // Assert
    const [request] = sent;
    expect(request.url).toBe(
      `https://dce.example.com/dataCollectionRules/${AZURE.dcrId}/streams/Custom-Infisical_CL?api-version=2023-01-01`
    );
    expect(request.headers.Authorization).toBe("Bearer azure-token");
    expect(request.timeout).toBe(30000);
    expect(JSON.parse(request.body as string)).toEqual(
      EVENTS.map((event) => ({ ...event, TimeGenerated: event.createdAt }))
    );
  });

  test.each([
    [LogProvider.Cribl, CRIBL, { Authorization: `Bearer ${CRIBL.token}` }],
    [LogProvider.SumoLogic, SUMO_LOGIC, { "x-sumo-token": SUMO_LOGIC.token }]
  ])("should send a %s batch as newline-delimited JSON", async (provider, credentials, authHeader) => {
    // Action
    await clients[provider].sendBatch(credentials, EVENTS);

    // Assert
    const [request] = sent;
    expect(request.body).toBe(EVENTS.map((event) => JSON.stringify(event)).join("\n"));
    expect(request.headers).toMatchObject({ "Content-Type": "application/x-ndjson", ...authHeader });
    expect(request.timeout).toBe(30000);
  });

  test("should send a custom batch as a JSON array with the stream's headers", async () => {
    // Action
    await clients[LogProvider.Custom].sendBatch(CUSTOM, EVENTS);

    // Assert
    const [request] = sent;
    expect(JSON.parse(request.body as string)).toEqual(EVENTS);
    expect(request.headers).toMatchObject({ "Content-Type": "application/json", "X-Api-Key": "secret" });
    expect(request.timeout).toBe(30000);
  });

  test("should send a Datadog batch tagged with the instance host and environment", async () => {
    // Action
    await clients[LogProvider.Datadog].sendBatch(DATADOG, EVENTS);

    // Assert
    const [request] = sent;
    expect(JSON.parse(request.body as string)).toEqual(
      EVENTS.map((event) => ({
        ...event,
        hostname: "app.infisical.com",
        ddsource: "infisical",
        service: "infisical",
        ddtags: "env:production"
      }))
    );
    expect(request.headers["DD-API-KEY"]).toBe(DATADOG.token);
    expect(request.timeout).toBe(30000);
  });
});

describe("log stream provider clients sendOne", () => {
  test.each([
    [LogProvider.Cribl, CRIBL],
    [LogProvider.Custom, CUSTOM]
  ])("should send one %s event as JSON within 5 seconds", async (provider, credentials) => {
    // Action
    await clients[provider].sendOne!(credentials, EVENTS[0]);

    // Assert
    const [request] = sent;
    expect(JSON.parse(request.body as string)).toEqual(EVENTS[0]);
    expect(request.headers["Content-Type"]).toBe("application/json");
    expect(request.timeout).toBe(5000);
  });

  test.each([LogProvider.Azure, LogProvider.Datadog, LogProvider.Splunk, LogProvider.SumoLogic])(
    "should not offer single delivery for %s",
    (provider) => {
      // Assert
      expect(Reflect.has(clients[provider], "sendOne")).toBe(false);
    }
  );
});

describe("log stream provider clients restoreMaskedValues", () => {
  test("should put back stored custom header values sent masked and drop a masked header the stream lacks", async () => {
    // Setup
    const readStored = vi.fn(async () => ({
      url: CUSTOM.url,
      headers: [
        { key: "Authorization", value: "Bearer stored" },
        { key: "X-Api-Key", value: "stored-key" }
      ]
    }));

    // Action
    const restored = await restoreMaskedValues(
      LogProvider.Custom,
      {
        url: CUSTOM.url,
        headers: [
          { key: "Authorization", value: MASKED_CREDENTIAL_VALUE },
          { key: "X-New", value: "new-value" },
          { key: "X-Gone", value: MASKED_CREDENTIAL_VALUE }
        ]
      },
      readStored
    );

    // Assert
    expect(restored.headers).toEqual([
      { key: "Authorization", value: "Bearer stored" },
      { key: "X-New", value: "new-value" }
    ]);
  });

  test.each(["constructor", "toString", "__proto__"])(
    "should drop a masked %s header the stream lacks rather than read an object built-in",
    async (key) => {
      // Action
      const restored = await restoreMaskedValues(
        LogProvider.Custom,
        { url: CUSTOM.url, headers: [{ key, value: MASKED_CREDENTIAL_VALUE }] },
        async () => CUSTOM
      );

      // Assert
      expect(restored.headers).toEqual([]);
    }
  );

  test("should put back the stored Sumo Logic token when it is sent masked", async () => {
    // Action
    const restored = await restoreMaskedValues(
      LogProvider.SumoLogic,
      { url: SUMO_LOGIC.url, token: MASKED_CREDENTIAL_VALUE },
      async () => SUMO_LOGIC
    );

    // Assert
    expect(restored).toEqual(SUMO_LOGIC);
  });

  test.each([
    [LogProvider.Custom, CUSTOM],
    [LogProvider.SumoLogic, SUMO_LOGIC]
  ])("should not read the stored %s credentials when nothing is masked", async (provider, credentials) => {
    // Setup
    const readStored = vi.fn(async () => credentials);

    // Action
    const restored = await restoreMaskedValues(provider, credentials, readStored);

    // Assert
    expect(restored).toEqual(credentials);
    expect(readStored).not.toHaveBeenCalled();
  });

  test.each([LogProvider.Azure, LogProvider.Cribl, LogProvider.Datadog])(
    "should have nothing to restore for %s, whose reads mask no credential",
    (provider) => {
      // Assert
      expect(Reflect.has(clients[provider], "restoreMaskedValues")).toBe(false);
    }
  );
});

describe("log stream provider clients destinationHost", () => {
  test.each([
    [LogProvider.Azure, "dce.example.com"],
    [LogProvider.Cribl, "cribl.example.com"],
    [LogProvider.Custom, "hooks.example.com"],
    [LogProvider.Datadog, "http-intake.logs.datadoghq.com"],
    [LogProvider.Splunk, "hec.example.com"],
    [LogProvider.SumoLogic, "sumo.example.com"]
  ])("should name only the %s host", (provider, host) => {
    // Assert
    expect(clients[provider].destinationHost(CREDENTIALS[provider])).toBe(host);
  });
});
