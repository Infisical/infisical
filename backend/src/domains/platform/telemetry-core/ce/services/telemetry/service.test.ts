import { describe, expect, test, vi } from "vitest";

import { InMemoryKeyStore } from "@app/domains/lib/key-store/testing/in-memory-key-store";
import { TelemetryEventType } from "@app/domains/lib/telemetry";
import { FakeInstanceConfigService } from "@app/domains/platform/instance-config-core/ce/testing/fake-instance-config-service";

import { AggregationShard } from "../../models/aggregation-shard";
import type { TTelemetryEvent } from "../../models/catalog";
import { buildTelemetryCore } from "../../testing/build-telemetry-core";
import { FakeProductAnalyticsClientFactory } from "../../testing/fake-product-analytics-client-factory";

vi.mock("@app/lib/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));

const setup = ({ config, currentOrgName }: Parameters<typeof buildTelemetryCore>[0] = {}) => {
  const clients = new FakeProductAnalyticsClientFactory();
  const keyStore = new InMemoryKeyStore();
  const { module } = buildTelemetryCore({
    keyStore,
    clientFactory: clients,
    config,
    instanceConfigService: new FakeInstanceConfigService(),
    ...(currentOrgName ? { currentOrgName } : {})
  });
  return { ...module, module, clients, keyStore };
};

const environmentCreated = (overrides: Partial<TTelemetryEvent> = {}) =>
  ({
    event: TelemetryEventType.EnvironmentCreated,
    distinctId: "user-1",
    organizationId: "org-1",
    properties: { projectId: "project-1", environmentName: "Staging", environmentSlug: "staging" },
    ...overrides
  }) as TTelemetryEvent;

const secretPulled = (overrides: Partial<TTelemetryEvent> = {}) =>
  ({
    event: TelemetryEventType.SecretPulled,
    distinctId: "user-1",
    organizationId: "org-1",
    properties: { numberOfSecrets: 3, environment: "prod", projectId: "project-1", secretPath: "/" },
    ...overrides
  }) as TTelemetryEvent;

const settle = () =>
  new Promise((resolve) => {
    setImmediate(resolve);
  });

describe("TelemetryService.record", () => {
  test("should send the event's channel as a property", async () => {
    // Setup
    const { telemetryService, clients } = setup();

    // Action
    await telemetryService.record(environmentCreated({ channel: "remote-mcp" }));

    // Assert
    expect(clients.shared.captured).toEqual([
      {
        event: TelemetryEventType.EnvironmentCreated,
        distinctId: "user-1",
        organizationId: "org-1",
        properties: {
          projectId: "project-1",
          environmentName: "Staging",
          environmentSlug: "staging",
          channel: "remote-mcp"
        }
      }
    ]);
  });

  test("should keep a channel sent in the event's own properties", async () => {
    // Setup
    const { telemetryService, clients } = setup();

    // Action
    await telemetryService.record({
      distinctId: "user-1",
      organizationId: "org-1",
      event: TelemetryEventType.SecretCreated,
      properties: { numberOfSecrets: 1, projectId: "project-1", environment: "dev", secretPath: "/", channel: "cli" }
    });

    // Assert
    expect(clients.shared.captured[0].properties).toMatchObject({ channel: "cli" });
  });

  test("should buffer an aggregated event with its channel and the request's org name", async () => {
    // Setup
    const { telemetryService, clients, keyStore } = setup({ currentOrgName: () => "Acme" });

    // Action
    await telemetryService.record(secretPulled({ channel: "remote-mcp" }));

    // Assert
    const shard = AggregationShard.forDistinctId(TelemetryEventType.SecretPulled, "user-1");
    const [[, fields]] = await keyStore.streamRange(shard.streamKey, "-", "+");
    expect(JSON.parse(fields[1])).toEqual({
      distinctId: "user-1",
      event: TelemetryEventType.SecretPulled,
      organizationId: "org-1",
      organizationName: "Acme",
      properties: {
        numberOfSecrets: 3,
        environment: "prod",
        projectId: "project-1",
        secretPath: "/",
        channel: "remote-mcp"
      }
    });
    expect(clients.shared.captured).toEqual([]);
  });

  test("should not create a person or refresh the org for an anonymous event", async () => {
    // Setup
    const { telemetryService, clients } = setup();

    // Action
    await telemetryService.record(environmentCreated({ anonymous: true }));
    await settle();

    // Assert
    expect(clients.shared.captured[0]).toMatchObject({
      organizationId: "org-1",
      properties: { $process_person_profile: false }
    });
    expect(clients.shared.groups).toEqual([]);
  });

  test("should send an event once within its dedup window", async () => {
    // Setup
    const { telemetryService, clients } = setup();
    const event = environmentCreated({ dedup: { key: "viewed", ttlSeconds: 60 } });

    // Action
    await telemetryService.record(event);
    await telemetryService.record(event);

    // Assert
    expect(clients.shared.captured).toHaveLength(1);
  });

  test("should refresh the org's group properties at most once an hour", async () => {
    // Setup
    const { telemetryService, clients } = setup();

    // Action
    await telemetryService.record(environmentCreated({ organizationName: "Acme" }));
    await settle();
    await telemetryService.record(environmentCreated());
    await settle();

    // Assert
    expect(clients.shared.groups).toEqual([
      { organizationId: "org-1", properties: expect.objectContaining({ name: "Acme", region: "us" }) as unknown }
    ]);
  });

  test("should count secret activity and send the instance id only outside Infisical Cloud", async () => {
    // Setup
    const selfHosted = setup({ config: { isInfisicalCloud: false } });
    const cloud = setup();

    // Action
    for (const { telemetryService } of [selfHosted, cloud]) {
      // eslint-disable-next-line no-await-in-loop
      await telemetryService.record(secretPulled());
      // eslint-disable-next-line no-await-in-loop
      await telemetryService.record(environmentCreated());
    }

    // Assert
    expect(await selfHosted.secretActivityService.getTotals()).toEqual({
      numberOfSecretProcessed: 3,
      numberOfSecretOperationsMade: 1
    });
    expect(selfHosted.clients.shared.captured[0].properties).toHaveProperty("instanceId");
    expect(await cloud.secretActivityService.getTotals()).toEqual({
      numberOfSecretProcessed: 0,
      numberOfSecretOperationsMade: 0
    });
    expect(cloud.clients.shared.captured[0].properties).not.toHaveProperty("instanceId");
  });

  test("should do nothing when telemetry is disabled", async () => {
    // Setup
    const { telemetryService, secretActivityService, clients } = setup({
      config: { isTelemetryEnabled: false, isInfisicalCloud: false }
    });

    // Action
    await telemetryService.record(environmentCreated());
    await telemetryService.record(secretPulled());

    // Assert
    expect(clients.shared.captured).toEqual([]);
    expect(await secretActivityService.getTotals()).toEqual({
      numberOfSecretProcessed: 0,
      numberOfSecretOperationsMade: 0
    });
  });
});

describe("TelemetryService.identifyUser", () => {
  test("should identify a user once a day unless dedup is skipped", async () => {
    // Setup
    const { telemetryService, clients } = setup();

    // Action
    await telemetryService.identifyUser("ana@acme.com", { email: "ana@acme.com" });
    await telemetryService.identifyUser("ana@acme.com", { email: "ana@acme.com" });
    await telemetryService.identifyUser("ana@acme.com", { email: "ana@acme.com" }, { skipDedup: true });

    // Assert
    expect(clients.shared.identified).toHaveLength(2);
  });
});

describe("TelemetryService.identifyIdentity", () => {
  test("should identify a machine identity once a day per auth method, labelled as one", async () => {
    // Setup
    const { telemetryService, clients } = setup();

    // Action
    await telemetryService.identifyIdentity("id-1", { name: "ci", authMethod: "aws-auth" });
    await telemetryService.identifyIdentity("id-1", { name: "ci", authMethod: "aws-auth" });
    await telemetryService.identifyIdentity("id-1", { name: "ci", authMethod: "oidc-auth" });

    // Assert
    expect(clients.shared.identified).toEqual(
      ["aws-auth", "oidc-auth"].map((authMethod) => ({
        distinctId: "identity-id-1",
        properties: { name: "[Machine Identity] ci", actorType: "identity", authMethod }
      }))
    );
  });
});
