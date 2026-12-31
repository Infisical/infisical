import { randomUUID } from "node:crypto";

import { FastifyInstance } from "fastify";
import { vi } from "vitest";

import { PostHogEventTypes } from "@app/domains/lib/telemetry";
import { EventType } from "@app/domains/platform/audit-log-core/ce/module";
import { AuthMode } from "@app/lib/auth/actor-types";

import { Finding } from "../models/finding";
import { SecretScanningDataSource, SecretScanningFindingStatus } from "../models/secret-scanning-enums";
import {
  buildRouterTestServer,
  ORG_ID,
  PROJECT_ID,
  recordedEntries,
  REQUEST_ACTOR
} from "../testing/build-router-test-server";
import { registerSecretScanningRouter } from "./secret-scanning-router";

vi.mock("@app/lib/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));

vi.mock("@app/lib/config/env", () => ({
  getConfig: () => ({ OTEL_TELEMETRY_COLLECTION_ENABLED: false }),
  getOriginalConfig: () => ({})
}));

const { Unresolved, Resolved, Ignore, FalsePositive } = SecretScanningFindingStatus;

const finding = (overrides: Record<string, unknown> = {}) => ({
  id: randomUUID(),
  rule: "aws-access-token",
  severity: "high",
  status: Unresolved,
  fingerprint: "fingerprint",
  scanId: randomUUID(),
  resourceId: randomUUID(),
  resourceName: "acme/api",
  projectId: "project-of-finding",
  dataSourceId: randomUUID(),
  dataSourceName: "my-source",
  dataSourceType: SecretScanningDataSource.GitHub,
  details: {
    description: "",
    startLine: 1,
    endLine: 1,
    startColumn: 1,
    endColumn: 2,
    file: ".env",
    link: "",
    symlinkFile: "",
    commit: "abc",
    entropy: 1,
    author: "",
    email: "",
    date: "",
    message: "",
    tags: [],
    ruleID: "aws-access-token",
    fingerprint: "fingerprint"
  },
  locationCount: 1,
  resources: [] as { id: string; name: string }[],
  lastDetectedAt: new Date(),
  createdAt: new Date(),
  updatedAt: new Date(),
  ...overrides
});

const resourceOfFinding = (name: string) => ({
  id: randomUUID(),
  name,
  dataSourceId: randomUUID(),
  dataSourceName: "my-source",
  dataSourceType: SecretScanningDataSource.GitHub,
  locationCount: 1
});

const updated = (
  status: SecretScanningFindingStatus,
  previousStatus?: SecretScanningFindingStatus,
  overrides: Record<string, unknown> = {}
) => ({ finding: finding({ status, ...overrides }), projectId: "project-of-finding", previousStatus });

const closedTelemetry = (status: SecretScanningFindingStatus) => ({
  event: PostHogEventTypes.SecretScanningFindingClosed,
  organizationId: ORG_ID,
  properties: { status }
});

describe("Secret Scanning routes", () => {
  let app: FastifyInstance | undefined;

  const build = async (options?: { authMode?: AuthMode }) => {
    const server = await buildRouterTestServer(registerSecretScanningRouter, options);
    app = server.app;
    return server;
  };

  afterEach(async () => {
    await app?.close();
    app = undefined;
  });

  describe("PATCH /findings/:findingId", () => {
    test.each([
      { previousStatus: Unresolved, status: Resolved, sent: true },
      { previousStatus: Unresolved, status: Ignore, sent: true },
      { previousStatus: Resolved, status: Unresolved, sent: false },
      { previousStatus: Resolved, status: FalsePositive, sent: false },
      { previousStatus: undefined, status: Resolved, sent: false }
    ])(
      "should send the finding closed telemetry: $sent, from $previousStatus to $status",
      async ({ previousStatus, status, sent }) => {
        // Setup
        const { app: server, services } = await build();
        services.findingsService.updateFinding.mockResolvedValue(updated(status, previousStatus));

        // Action
        const res = await server.inject({ method: "PATCH", url: `/findings/${randomUUID()}`, payload: { status } });

        // Assert
        expect(res.statusCode).toBe(200);
        expect(recordedEntries(services.telemetry.record)).toEqual(sent ? [closedTelemetry(status)] : []);
      }
    );
  });

  describe("PATCH /findings", () => {
    test("should audit each finding on its own and count only the ones it closed", async () => {
      // Setup
      const { app: server, services } = await build();
      const [first, second] = [randomUUID(), randomUUID()];
      services.findingsService.updateFinding.mockImplementation(async ({ findingId }: { findingId: string }) =>
        findingId === first
          ? updated(Resolved, Unresolved, { id: first, resourceName: "acme/api" })
          : { ...updated(Unresolved, Ignore, { id: second, resourceName: "acme/web" }), projectId: "other-project" }
      );

      // Action
      const res = await server.inject({
        method: "PATCH",
        url: "/findings",
        payload: [
          { findingId: first, status: Resolved, triageComment: "rotated" },
          { findingId: second, status: Unresolved }
        ]
      });

      // Assert
      expect(res.statusCode).toBe(200);
      expect(recordedEntries(services.auditLogRecorderService.record)).toMatchObject([
        {
          projectId: "project-of-finding",
          event: {
            type: EventType.SECRET_SCANNING_FINDING_UPDATE,
            metadata: { findingId: first, status: Resolved, triageComment: "rotated", resourceName: "acme/api" }
          }
        },
        {
          projectId: "other-project",
          event: {
            type: EventType.SECRET_SCANNING_FINDING_UPDATE,
            metadata: { findingId: second, status: Unresolved, resourceName: "acme/web" }
          }
        }
      ]);
      expect(recordedEntries(services.telemetry.record)).toEqual([closedTelemetry(Resolved)]);
    });

    test("should fail the request when one finding in the batch fails", async () => {
      // Setup
      const { app: server, services } = await build();
      const missing = randomUUID();
      services.findingsService.updateFinding.mockImplementation(async ({ findingId }: { findingId: string }) => {
        if (findingId === missing) throw Finding.notFound(missing);
        return updated(Resolved, Unresolved);
      });

      // Action
      const res = await server.inject({
        method: "PATCH",
        url: "/findings",
        payload: [
          { findingId: randomUUID(), status: Resolved },
          { findingId: missing, status: Resolved }
        ]
      });

      // Assert
      expect(res.statusCode).toBe(404);
      expect(res.json()).toMatchObject({ message: expect.stringContaining(missing) as string });
    });
  });

  describe("GET /findings", () => {
    test("should pass every filter and the scope's project to the service", async () => {
      // Setup
      const { app: server, services } = await build();
      services.findingsService.listFindings.mockResolvedValue({ findings: [], totalCount: 0 });
      const filter = {
        status: Ignore,
        dataSourceId: randomUUID(),
        resourceId: randomUUID(),
        scanId: randomUUID(),
        orderBy: "rule",
        orderDirection: "asc",
        offset: 20,
        limit: 10
      };
      const query = new URLSearchParams(Object.entries(filter).map(([key, value]) => [key, String(value)]));

      // Action
      const res = await server.inject({ method: "GET", url: `/findings?${query.toString()}` });

      // Assert
      expect(res.statusCode).toBe(200);
      expect(services.findingsService.listFindings).toHaveBeenCalledWith({
        projectId: PROJECT_ID,
        filter,
        actor: REQUEST_ACTOR
      });
    });
  });

  describe("GET /findings/:findingId/locations", () => {
    const api = resourceOfFinding("acme/api");
    const web = resourceOfFinding("acme/web");

    test.each([
      { query: `?resourceId=${web.id}`, audited: [web] },
      { query: "", audited: [api, web] }
    ])("should audit the resources asked for with query '$query'", async ({ query, audited }) => {
      // Setup
      const { app: server, services } = await build();
      services.findingsService.listFindingLocations.mockResolvedValue({
        locations: [],
        totalCount: 0,
        finding: finding({ resources: [api, web] })
      });

      // Action
      const res = await server.inject({ method: "GET", url: `/findings/${randomUUID()}/locations${query}` });

      // Assert
      expect(res.statusCode).toBe(200);
      const [{ event }] = recordedEntries(services.auditLogRecorderService.record);
      expect(event.metadata?.resources).toEqual(audited.map(({ id, name }) => ({ id, name })));
    });
  });

  describe("auth modes", () => {
    test("should refuse an OAuth app on PATCH /configs", async () => {
      // Setup
      const { app: server } = await build({ authMode: AuthMode.OAUTH });

      // Action
      const res = await server.inject({ method: "PATCH", url: "/configs", payload: { content: null } });

      // Assert
      expect(res.statusCode).toBe(403);
    });

    test.each([{ url: "/data-sources-dashboard?projectId=project-1" }, { url: "/unresolved-findings-count" }])(
      "should refuse a machine identity on GET $url",
      async ({ url }) => {
        // Setup
        const { app: server } = await build({ authMode: AuthMode.IDENTITY_ACCESS_TOKEN });

        // Action
        const res = await server.inject({ method: "GET", url });

        // Assert
        expect(res.statusCode).toBe(403);
      }
    );
  });
});
