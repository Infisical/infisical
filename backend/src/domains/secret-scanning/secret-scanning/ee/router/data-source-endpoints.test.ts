import { randomUUID } from "node:crypto";

import { FastifyInstance } from "fastify";
import { vi } from "vitest";

import { PostHogEventTypes } from "@app/domains/lib/telemetry";
import { AppConnectionProvider } from "@app/domains/platform/app-connections/ce/module";
import { EventType } from "@app/domains/platform/audit-log-core/ce/module";
import { AuthMode } from "@app/lib/auth/actor-types";
import { logger } from "@app/lib/logger";

import { SecretScanningAlertEvent } from "../models/secret-scanning-alert-defaults";
import { SecretScanningDataSource } from "../models/secret-scanning-enums";
import {
  buildRouterTestServer,
  ORG_ID,
  PROJECT_ID,
  recordedEntries,
  REQUEST_ACTOR
} from "../testing/build-router-test-server";
import { registerSecretScanningDataSourceRouters } from "./data-source-router";

vi.mock("@app/lib/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));

vi.mock("@app/lib/config/env", () => ({
  getConfig: () => ({ OTEL_TELEMETRY_COLLECTION_ENABLED: false }),
  getOriginalConfig: () => ({})
}));

const BASE_URL = "/data-sources/github";
const TYPE = SecretScanningDataSource.GitHub;
const DATA_SOURCE_ID = "9d2e4c1a-7b3f-4e8d-a6c5-1b2a3c4d5e6f";
const CONNECTION_ID = "1b9c7a52-2f64-4d0e-9a43-6f1d8c2b7e10";

const dataSource = (overrides: Record<string, unknown> = {}) => ({
  id: DATA_SOURCE_ID,
  name: "my-source",
  type: TYPE,
  config: {},
  connectionId: CONNECTION_ID,
  connection: { app: AppConnectionProvider.GitHubRadar, name: "radar", id: CONNECTION_ID },
  projectId: "project-of-data-source",
  isDiscoveryEnabled: false,
  createdAt: new Date("2026-01-02T03:04:05.000Z"),
  updatedAt: new Date("2026-01-02T03:04:05.000Z"),
  ...overrides
});

const resource = (name: string) => ({
  id: randomUUID(),
  externalId: name,
  name,
  dataSourceId: DATA_SOURCE_ID,
  createdAt: new Date(),
  updatedAt: new Date()
});

const added = (...names: string[]) => ({
  resources: names.map(resource),
  projectId: "project-of-data-source",
  dataSourceName: "my-source"
});

const CREATE_BODY = { name: "my-source", connectionId: CONNECTION_ID, config: {} };

describe("Secret Scanning data source routes", () => {
  let app: FastifyInstance | undefined;

  const build = async (options?: { authMode?: AuthMode }) => {
    const server = await buildRouterTestServer(registerSecretScanningDataSourceRouters, options);
    app = server.app;
    return server;
  };

  afterEach(async () => {
    await app?.close();
    app = undefined;
    vi.clearAllMocks();
  });

  describe("POST /data-sources/:type", () => {
    test("should take the project, type and actor from the request over anything the body sends", async () => {
      // Setup
      const { app: server, services } = await build();
      services.dataSourcesService.createDataSource.mockResolvedValue(dataSource());

      // Action
      const res = await server.inject({
        method: "POST",
        url: BASE_URL,
        payload: {
          ...CREATE_BODY,
          projectId: "project-from-body",
          type: SecretScanningDataSource.GitLab,
          actor: { orgId: "other-org" }
        }
      });

      // Assert
      expect(res.statusCode).toBe(200);
      expect(services.dataSourcesService.createDataSource).toHaveBeenCalledWith({
        name: "my-source",
        connectionId: CONNECTION_ID,
        config: { isScanMergeCommitsEnabled: true },
        projectId: PROJECT_ID,
        type: TYPE,
        actor: REQUEST_ACTOR
      });
    });

    test("should audit only each alert's event and channel types, never channel config", async () => {
      // Setup
      const { app: server, services } = await build();
      services.dataSourcesService.createDataSource.mockResolvedValue(dataSource());
      const channel = {
        name: "ops",
        channelType: "webhook",
        config: { url: "https://hooks.example.com/T000/secret-path", signingSecret: "do-not-log" }
      };

      // Action
      await server.inject({
        method: "POST",
        url: BASE_URL,
        payload: {
          ...CREATE_BODY,
          alerts: [{ eventType: SecretScanningAlertEvent.SecretsDetected, channels: [channel] }]
        }
      });

      // Assert
      expect(services.dataSourcesService.createDataSource).toHaveBeenCalledWith(
        expect.objectContaining({
          alerts: [{ eventType: SecretScanningAlertEvent.SecretsDetected, channels: [channel] }]
        })
      );
      expect(services.auditLogRecorderService.record.mock.calls).toEqual([
        [
          REQUEST_ACTOR,
          {
            projectId: "project-of-data-source",
            event: {
              type: EventType.SECRET_SCANNING_DATA_SOURCE_CREATE,
              metadata: {
                dataSourceId: DATA_SOURCE_ID,
                type: TYPE,
                name: "my-source",
                connectionId: CONNECTION_ID,
                config: { isScanMergeCommitsEnabled: true },
                alerts: [{ eventType: SecretScanningAlertEvent.SecretsDetected, channelTypes: ["webhook"] }]
              }
            }
          }
        ]
      ]);
    });

    test("should add all accessible resources after the create is audited and counted when discovery is on", async () => {
      // Setup
      const { app: server, services } = await build();
      services.dataSourcesService.createDataSource.mockResolvedValue(dataSource({ isDiscoveryEnabled: true }));
      services.resourcesService.addAllResources.mockResolvedValue(added("acme/api", "acme/web"));

      // Action
      const res = await server.inject({ method: "POST", url: BASE_URL, payload: CREATE_BODY });

      // Assert
      expect(res.statusCode).toBe(200);
      expect(services.resourcesService.addAllResources).toHaveBeenCalledWith({
        type: TYPE,
        dataSourceId: DATA_SOURCE_ID,
        actor: REQUEST_ACTOR
      });
      const [createAudited, resourcesAudited] = services.auditLogRecorderService.record.mock.invocationCallOrder;
      const [createCounted, resourcesCounted] = services.telemetry.record.mock.invocationCallOrder;
      const [addedAt] = services.resourcesService.addAllResources.mock.invocationCallOrder;
      const order = [createAudited, createCounted, addedAt, resourcesCounted, resourcesAudited];
      expect(order).toEqual([...order].sort((a, b) => a - b));
      expect(recordedEntries(services.telemetry.record)).toEqual([
        {
          event: PostHogEventTypes.SecretScanningDataSourceCreated,
          organizationId: ORG_ID,
          properties: { dataSourceId: DATA_SOURCE_ID, projectId: "project-of-data-source", type: TYPE }
        },
        {
          event: PostHogEventTypes.SecretScanningResourcesAdded,
          organizationId: ORG_ID,
          properties: { type: TYPE, resourceCount: 2, source: "discovery" }
        }
      ]);
      expect(recordedEntries(services.auditLogRecorderService.record).map(({ event }) => event.type)).toEqual([
        EventType.SECRET_SCANNING_DATA_SOURCE_CREATE,
        EventType.SECRET_SCANNING_RESOURCE_ADD
      ]);
    });

    test("should not add resources when discovery is off", async () => {
      // Setup
      const { app: server, services } = await build();
      services.dataSourcesService.createDataSource.mockResolvedValue(dataSource());

      // Action
      await server.inject({ method: "POST", url: BASE_URL, payload: CREATE_BODY });

      // Assert
      expect(services.resourcesService.addAllResources).not.toHaveBeenCalled();
    });

    test("should still answer 200 and only log when adding the resources fails", async () => {
      // Setup
      const { app: server, services } = await build();
      services.dataSourcesService.createDataSource.mockResolvedValue(dataSource({ isDiscoveryEnabled: true }));
      const failure = new Error("provider is down");
      services.resourcesService.addAllResources.mockRejectedValue(failure);

      // Action
      const res = await server.inject({ method: "POST", url: BASE_URL, payload: CREATE_BODY });

      // Assert
      expect(res.statusCode).toBe(200);
      expect(res.json()).toMatchObject({ dataSource: { id: DATA_SOURCE_ID } });
      expect(logger.error).toHaveBeenCalledWith(failure, expect.stringContaining(DATA_SOURCE_ID));
      expect(services.auditLogRecorderService.record).toHaveBeenCalledTimes(1);
    });
  });

  describe("PATCH /data-sources/:type/:dataSourceId", () => {
    test.each([
      { isDiscoveryNewlyEnabled: true, calls: 1 },
      { isDiscoveryNewlyEnabled: false, calls: 0 }
    ])(
      "should add all resources $calls times when isDiscoveryNewlyEnabled is $isDiscoveryNewlyEnabled",
      async ({ isDiscoveryNewlyEnabled, calls }) => {
        // Setup
        const { app: server, services } = await build();
        services.dataSourcesService.updateDataSource.mockResolvedValue({
          dataSource: dataSource({ isDiscoveryEnabled: true }),
          isDiscoveryNewlyEnabled
        });
        services.resourcesService.addAllResources.mockResolvedValue(added());

        // Action
        const res = await server.inject({
          method: "PATCH",
          url: `${BASE_URL}/${DATA_SOURCE_ID}`,
          payload: { isDiscoveryEnabled: true }
        });

        // Assert
        expect(res.statusCode).toBe(200);
        expect(services.resourcesService.addAllResources).toHaveBeenCalledTimes(calls);
      }
    );
  });

  describe("resources added telemetry", () => {
    const addOne = { url: `${BASE_URL}/${DATA_SOURCE_ID}/resources`, payload: { resourceName: "acme/api" } };
    const addAll = { url: `${BASE_URL}/${DATA_SOURCE_ID}/resources/all`, payload: undefined };

    test.each([
      { route: addOne, method: "addResource" as const, source: "manual" },
      { route: addAll, method: "addAllResources" as const, source: "all" }
    ])("should send it with source $source", async ({ route, method, source }) => {
      // Setup
      const { app: server, services } = await build();
      services.resourcesService[method].mockResolvedValue(added("acme/api"));

      // Action
      const res = await server.inject({ method: "POST", ...route });

      // Assert
      expect(res.statusCode).toBe(200);
      expect(services.telemetry.record).toHaveBeenCalledWith(expect.anything(), {
        event: PostHogEventTypes.SecretScanningResourcesAdded,
        organizationId: ORG_ID,
        properties: { type: TYPE, resourceCount: 1, source }
      });
    });

    test.each([
      { route: addOne, method: "addResource" as const },
      { route: addAll, method: "addAllResources" as const }
    ])("should audit $method but not count it when it adds nothing", async ({ route, method }) => {
      // Setup
      const { app: server, services } = await build();
      services.resourcesService[method].mockResolvedValue(added());

      // Action
      const res = await server.inject({ method: "POST", ...route });

      // Assert
      expect(res.statusCode).toBe(200);
      expect(services.telemetry.record).not.toHaveBeenCalled();
      expect(recordedEntries(services.auditLogRecorderService.record)).toMatchObject([
        {
          event: {
            type: EventType.SECRET_SCANNING_RESOURCE_ADD,
            metadata: { dataSourceId: DATA_SOURCE_ID, resources: [] }
          }
        }
      ]);
    });

    test("should send nothing when discovery adds nothing", async () => {
      // Setup
      const { app: server, services } = await build();
      services.dataSourcesService.createDataSource.mockResolvedValue(dataSource({ isDiscoveryEnabled: true }));
      services.resourcesService.addAllResources.mockResolvedValue(added());

      // Action
      await server.inject({ method: "POST", url: BASE_URL, payload: CREATE_BODY });

      // Assert
      expect(recordedEntries(services.telemetry.record).map(({ event }) => event)).toEqual([
        PostHogEventTypes.SecretScanningDataSourceCreated
      ]);
      expect(services.auditLogRecorderService.record).toHaveBeenCalledTimes(1);
    });
  });

  test.each([
    {
      name: "an update",
      request: { method: "PATCH" as const, payload: { name: "renamed" } },
      event: {
        type: EventType.SECRET_SCANNING_DATA_SOURCE_UPDATE,
        metadata: { dataSourceId: DATA_SOURCE_ID, type: TYPE, name: "renamed" }
      }
    },
    {
      name: "a delete",
      request: { method: "DELETE" as const },
      event: {
        type: EventType.SECRET_SCANNING_DATA_SOURCE_DELETE,
        metadata: { type: TYPE, dataSourceId: DATA_SOURCE_ID }
      }
    }
  ])("should audit $name under the data source's project", async ({ request, event }) => {
    // Setup
    const { app: server, services } = await build();
    services.dataSourcesService.updateDataSource.mockResolvedValue({
      dataSource: dataSource(),
      isDiscoveryNewlyEnabled: false
    });
    services.dataSourcesService.deleteDataSource.mockResolvedValue(dataSource());

    // Action
    const res = await server.inject({ ...request, url: `${BASE_URL}/${DATA_SOURCE_ID}` });

    // Assert
    expect(res.statusCode).toBe(200);
    expect(recordedEntries(services.auditLogRecorderService.record)).toEqual([
      { projectId: "project-of-data-source", event }
    ]);
  });

  describe("auth modes", () => {
    test.each([
      { method: "POST" as const, url: BASE_URL },
      { method: "PATCH" as const, url: `${BASE_URL}/${DATA_SOURCE_ID}` },
      { method: "DELETE" as const, url: `${BASE_URL}/${DATA_SOURCE_ID}` },
      { method: "POST" as const, url: `${BASE_URL}/${DATA_SOURCE_ID}/resources` },
      { method: "DELETE" as const, url: `${BASE_URL}/${DATA_SOURCE_ID}/resources/${DATA_SOURCE_ID}` }
    ])("should refuse an OAuth app on $method $url", async (request) => {
      // Setup
      const { app: server } = await build({ authMode: AuthMode.OAUTH });

      // Action
      const res = await server.inject(request);

      // Assert
      expect(res.statusCode).toBe(403);
    });

    const item = `${BASE_URL}/${DATA_SOURCE_ID}`;
    const routes = [
      { method: "POST" as const, url: `${item}/resources/all`, allowed: [AuthMode.JWT] },
      { method: "GET" as const, url: `${item}/resources-dashboard`, allowed: [AuthMode.JWT, AuthMode.OAUTH] },
      { method: "GET" as const, url: `${item}/available-resources`, allowed: [AuthMode.JWT, AuthMode.OAUTH] },
      { method: "GET" as const, url: `${item}/scans-dashboard`, allowed: [AuthMode.JWT, AuthMode.OAUTH] }
    ];
    const cases = routes.flatMap(({ method, url, allowed }) =>
      [AuthMode.JWT, AuthMode.OAUTH, AuthMode.IDENTITY_ACCESS_TOKEN].map((authMode) => ({
        method,
        url,
        authMode,
        status: allowed.includes(authMode) ? 200 : 403
      }))
    );

    test.each(cases)(
      "should answer $status to $authMode on $method $url",
      async ({ method, url, authMode, status }) => {
        // Setup
        const { app: server, services } = await build({ authMode });
        services.resourcesService.addAllResources.mockResolvedValue(added());
        services.resourcesService.listResourcesWithDetails.mockResolvedValue({ resources: [], totalCount: 0 });
        services.resourcesService.listAvailableResources.mockResolvedValue({ resources: [] });
        services.scansService.listScansWithDetails.mockResolvedValue({ scans: [] });

        // Action
        const res = await server.inject({ method, url });

        // Assert
        expect(res.statusCode).toBe(status);
      }
    );
  });
});
