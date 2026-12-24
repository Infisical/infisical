import Fastify, { FastifyInstance } from "fastify";
import { afterEach, describe, expect, test, vi } from "vitest";

import { AuditLogEventClass, EventType } from "@app/domains/platform/audit-log-core/ce/module";
import { AuthMode } from "@app/lib/auth/actor-types";
import { fastifyErrHandler } from "@app/server/plugins/error-handler";
import { serializerCompiler, validatorCompiler, ZodTypeProvider } from "@app/server/plugins/fastify-zod";

import { registerProjectAuditLogSettingsRouter } from "./project-audit-log-settings-router";

vi.mock("@app/lib/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));

vi.mock("@app/lib/config/env", () => ({
  getConfig: () => ({ OTEL_TELEMETRY_COLLECTION_ENABLED: false }),
  getOriginalConfig: () => ({})
}));

// Projects carried over from MongoDB kept their ObjectId as their ID.
const LEGACY_PROJECT_ID = "5f1b3c9d8e2a4b6c7d8e9f01";
const ACTOR = { orgId: "3f1c3b5e-0e6c-4a43-9a5b-0d8e1a2c4b6d", principal: { type: "user", id: "user-1" } };
const EVENT_CLASSES = [{ eventClass: AuditLogEventClass.DataAccess, isEnabled: false }];
const SETTINGS = { eventClasses: EVENT_CLASSES, shouldUseNewPrivilegeSystem: true };

const buildServer = async () => {
  const auditLogSettingsService = {
    getProjectSettings: vi.fn().mockResolvedValue(SETTINGS),
    updateProjectSettings: vi.fn().mockResolvedValue(SETTINGS)
  };
  const record = vi.fn().mockResolvedValue(undefined);

  const app = Fastify({ logger: false }).withTypeProvider<ZodTypeProvider>();
  app.setValidatorCompiler(validatorCompiler);
  app.setSerializerCompiler(serializerCompiler);
  app.addHook("onRequest", async (req) => {
    Object.assign(req, { auth: { authMode: AuthMode.JWT }, actor: ACTOR });
  });
  await app.register(fastifyErrHandler);
  await app.register(registerProjectAuditLogSettingsRouter as never, {
    prefix: "/api/v1/projects",
    auditLogSettingsService,
    auditLogRecorderService: { record }
  });
  await app.ready();

  return { app, auditLogSettingsService, record };
};

describe("project audit log settings routes", () => {
  let app: FastifyInstance | undefined;

  afterEach(async () => {
    await app?.close();
    app = undefined;
  });

  test("should return the settings of a project with a legacy ID", async () => {
    // Setup
    const server = await buildServer();
    app = server.app;

    // Action
    const res = await app.inject({ method: "GET", url: `/api/v1/projects/${LEGACY_PROJECT_ID}/audit-log-settings` });

    // Assert
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ auditLogSettings: SETTINGS });
    expect(server.auditLogSettingsService.getProjectSettings).toHaveBeenCalledWith({
      actor: ACTOR,
      projectId: LEGACY_PROJECT_ID
    });
  });

  test("should update the settings of a project with a legacy ID and record it", async () => {
    // Setup
    const server = await buildServer();
    app = server.app;

    // Action
    const res = await app.inject({
      method: "PUT",
      url: `/api/v1/projects/${LEGACY_PROJECT_ID}/audit-log-settings`,
      payload: { eventClasses: EVENT_CLASSES }
    });

    // Assert
    expect(res.statusCode).toBe(200);
    expect(server.auditLogSettingsService.updateProjectSettings).toHaveBeenCalledWith({
      actor: ACTOR,
      projectId: LEGACY_PROJECT_ID,
      eventClasses: EVENT_CLASSES
    });
    expect(server.record).toHaveBeenCalledWith(ACTOR, {
      projectId: LEGACY_PROJECT_ID,
      event: {
        type: EventType.UPDATE_AUDIT_LOG_SETTINGS,
        metadata: { scope: "project", eventClasses: EVENT_CLASSES }
      }
    });
  });

  test.each([
    ["a blank project ID", "%20"],
    ["a project ID longer than the column", "a".repeat(37)]
  ])("should refuse %s", async (_, projectId) => {
    // Setup
    const server = await buildServer();
    app = server.app;

    // Action
    const res = await app.inject({ method: "GET", url: `/api/v1/projects/${projectId}/audit-log-settings` });

    // Assert
    expect(res.statusCode).toBe(422);
    expect(server.auditLogSettingsService.getProjectSettings).not.toHaveBeenCalled();
  });
});
