import Fastify, { FastifyPluginAsync } from "fastify";
import { vi } from "vitest";

import { AuthMode } from "@app/lib/auth/actor-types";
import { fastifyErrHandler } from "@app/server/plugins/error-handler";
import { serializerCompiler, validatorCompiler, ZodTypeProvider } from "@app/server/plugins/fastify-zod";

import type { TSecretScanningRouterServices } from "../router/types";

export const ORG_ID = "3f1c3b5e-0e6c-4a43-9a5b-0d8e1a2c4b6d";
export const PROJECT_ID = "project-from-scope";
export const REQUEST_ACTOR = { orgId: ORG_ID, principal: { type: "user", id: "user-1" } };

export const stubRouterServices = () => ({
  dataSourcesService: {
    listDataSources: vi.fn(),
    listDataSourcesWithDetails: vi.fn(),
    getDataSourceById: vi.fn(),
    getDataSourceByName: vi.fn(),
    createDataSource: vi.fn(),
    updateDataSource: vi.fn(),
    deleteDataSource: vi.fn()
  },
  resourcesService: {
    listResources: vi.fn(),
    listResourcesWithDetails: vi.fn(),
    listAvailableResources: vi.fn(),
    addResource: vi.fn(),
    addAllResources: vi.fn(),
    removeResource: vi.fn()
  },
  scansService: { triggerScan: vi.fn(), listScans: vi.fn(), listScansWithDetails: vi.fn() },
  findingsService: {
    countUnresolvedFindings: vi.fn(),
    listFindings: vi.fn(),
    listFindingLocations: vi.fn(),
    updateFinding: vi.fn()
  },
  scanConfigService: { getConfig: vi.fn(), saveConfig: vi.fn() },
  auditLogRecorderService: { record: vi.fn().mockResolvedValue(undefined) },
  telemetry: { record: vi.fn() }
});

export const buildRouterTestServer = async (
  register: (server: never, services: TSecretScanningRouterServices) => Promise<void>,
  { authMode = AuthMode.JWT }: { authMode?: AuthMode } = {}
) => {
  const services = stubRouterServices();

  const app = Fastify({ logger: false }).withTypeProvider<ZodTypeProvider>();
  app.setValidatorCompiler(validatorCompiler);
  app.setSerializerCompiler(serializerCompiler);
  app.addHook("onRequest", async (req) => {
    Object.assign(req, { auth: { authMode }, actor: REQUEST_ACTOR, internalSecretScanningProjectId: PROJECT_ID });
  });
  await app.register(fastifyErrHandler);

  const router: FastifyPluginAsync = async (scope) =>
    register(scope as never, services as unknown as TSecretScanningRouterServices);
  await app.register(router);
  await app.ready();

  return { app, services };
};

export const recordedEntries = (record: { mock: { calls: unknown[][] } }) =>
  record.mock.calls.map((call) => call[1] as { event: { type?: string; metadata?: Record<string, unknown> } });
