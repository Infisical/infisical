import Fastify, { FastifyInstance } from "fastify";
import { vi } from "vitest";

import { EntityNotFoundError, RuleViolationError } from "@app/domains/lib/errors";
import { EventType } from "@app/domains/platform/audit-log-core/ce/module";
import { AuthMode } from "@app/lib/auth/actor-types";
import { fastifyErrHandler } from "@app/server/plugins/error-handler";
import { serializerCompiler, validatorCompiler, ZodTypeProvider } from "@app/server/plugins/fastify-zod";

import type { TGitHubAppSummary } from "../models/github-app";
import { registerGitHubAppRouter } from "./github-app-router";

vi.mock("@app/lib/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));

vi.mock("@app/lib/config/env", () => ({
  getConfig: () => ({ OTEL_TELEMETRY_COLLECTION_ENABLED: false }),
  getOriginalConfig: () => ({})
}));

const ORG_ID = "3f1c3b5e-0e6c-4a43-9a5b-0d8e1a2c4b6d";
const APP_ID = "9d2e4c1a-7b3f-4e8d-a6c5-1b2a3c4d5e6f";
const REQUEST_ACTOR = { orgId: ORG_ID, principal: { type: "user", id: "user-1" } };
const AUDIT_INFO = { ipAddress: "203.0.113.7", userAgent: "Mozilla/5.0", userAgentType: "web" };
const CREATED_AT = new Date("2026-01-02T03:04:05.000Z");

const summary = (overrides: Partial<TGitHubAppSummary> = {}): TGitHubAppSummary => ({
  id: APP_ID,
  orgId: ORG_ID,
  projectId: "project-1",
  name: "deploy-bot",
  appId: "123456",
  slug: "deploy-bot",
  clientId: "Iv1.abc",
  owner: "acme",
  host: null,
  instanceType: "cloud",
  connectionCount: 0,
  createdAt: CREATED_AT,
  updatedAt: CREATED_AT,
  ...overrides
});

const buildServer = async (
  service: Record<string, (...args: never[]) => Promise<unknown>>,
  { authMode = AuthMode.JWT }: { authMode?: AuthMode | null } = {}
) => {
  const record = vi.fn().mockResolvedValue(undefined);
  const forSession = vi.fn().mockResolvedValue({ orgId: ORG_ID, principal: { type: "user", id: "user-1" } });

  const app = Fastify({ logger: false }).withTypeProvider<ZodTypeProvider>();
  app.setValidatorCompiler(validatorCompiler);
  app.setSerializerCompiler(serializerCompiler);
  app.addHook("onRequest", async (req) => {
    Object.assign(
      req,
      authMode ? { auth: { authMode }, actor: REQUEST_ACTOR, auditLogInfo: AUDIT_INFO } : { auditLogInfo: AUDIT_INFO }
    );
  });
  await app.register(fastifyErrHandler);

  const gitHubAppsService = {
    listGitHubApps: vi.fn(),
    deleteGitHubApp: vi.fn(),
    initiateManifestCreation: vi.fn(),
    handleManifestCallback: vi.fn()
  };
  for (const [name, impl] of Object.entries(service)) {
    gitHubAppsService[name as keyof typeof gitHubAppsService].mockImplementation(impl);
  }

  await app.register(registerGitHubAppRouter as never, {
    prefix: "/api/v1/github-apps",
    gitHubAppsService,
    auditLogRecorderService: { record },
    actorContextService: { forSession }
  });
  await app.ready();

  return { app, record, forSession, gitHubAppsService };
};

describe("GitHub App routes", () => {
  let app: FastifyInstance | undefined;

  afterEach(async () => {
    await app?.close();
    app = undefined;
  });

  describe("GET /", () => {
    test("returns the apps with dates as ISO strings and null fields kept", async () => {
      const server = await buildServer({
        listGitHubApps: async () => [
          summary({ id: null, projectId: null, clientId: null, instanceType: null, createdAt: null, updatedAt: null }),
          summary({ connectionCount: 2 })
        ]
      });
      app = server.app;

      const res = await app.inject({ method: "GET", url: "/api/v1/github-apps?projectId=project-1" });

      expect(res.statusCode).toBe(200);
      expect(res.json()).toEqual({
        gitHubApps: [
          {
            ...summary(),
            id: null,
            projectId: null,
            clientId: null,
            instanceType: null,
            createdAt: null,
            updatedAt: null
          },
          { ...summary(), connectionCount: 2, createdAt: CREATED_AT.toISOString(), updatedAt: CREATED_AT.toISOString() }
        ]
      });
      expect(server.gitHubAppsService.listGitHubApps).toHaveBeenCalledWith(REQUEST_ACTOR, "project-1");
    });

    test("lists the org's apps when no project is given", async () => {
      const server = await buildServer({ listGitHubApps: async () => [] });
      app = server.app;

      const res = await app.inject({ method: "GET", url: "/api/v1/github-apps" });

      expect(res.statusCode).toBe(200);
      expect(res.json()).toEqual({ gitHubApps: [] });
      expect(server.gitHubAppsService.listGitHubApps).toHaveBeenCalledWith(REQUEST_ACTOR, undefined);
    });
  });

  describe("auth modes", () => {
    test.each([
      { method: "GET" as const, url: "/api/v1/github-apps", allowed: true },
      { method: "DELETE" as const, url: `/api/v1/github-apps/${APP_ID}`, allowed: false },
      {
        method: "POST" as const,
        url: "/api/v1/github-apps/manifest/initiate",
        allowed: false,
        body: { name: "deploy-bot", installState: "install-state" }
      }
    ])("a machine identity on $method $url is allowed: $allowed", async ({ method, url, allowed, body }) => {
      const server = await buildServer(
        {
          listGitHubApps: async () => [],
          deleteGitHubApp: async () => summary(),
          initiateManifestCreation: async () => ({ state: "s", manifest: {}, githubActionUrl: "https://github.com" })
        },
        { authMode: AuthMode.IDENTITY_ACCESS_TOKEN }
      );
      app = server.app;

      const res = await app.inject({ method, url, ...(body ? { body } : {}) });

      expect(res.statusCode).toBe(allowed ? 200 : 403);
    });

    test("routes other than the callback need a session", async () => {
      const server = await buildServer({ listGitHubApps: async () => [] }, { authMode: null });
      app = server.app;

      const res = await app.inject({ method: "GET", url: "/api/v1/github-apps" });

      expect(res.statusCode).toBe(401);
      expect(server.gitHubAppsService.listGitHubApps).not.toHaveBeenCalled();
    });
  });

  describe("DELETE /:id", () => {
    test("returns the deleted app and audits it on the request's actor", async () => {
      const server = await buildServer({ deleteGitHubApp: async () => summary() });
      app = server.app;

      const res = await app.inject({ method: "DELETE", url: `/api/v1/github-apps/${APP_ID}` });

      expect(res.statusCode).toBe(200);
      expect(res.json()).toEqual({
        gitHubApp: { ...summary(), createdAt: CREATED_AT.toISOString(), updatedAt: CREATED_AT.toISOString() }
      });
      expect(server.gitHubAppsService.deleteGitHubApp).toHaveBeenCalledWith(APP_ID, REQUEST_ACTOR);
      expect(server.record).toHaveBeenCalledTimes(1);
      expect(server.record).toHaveBeenCalledWith(REQUEST_ACTOR, {
        projectId: "project-1",
        event: {
          type: EventType.DELETE_GITHUB_APP,
          metadata: {
            gitHubAppId: APP_ID,
            name: "deploy-bot",
            appId: "123456",
            slug: "deploy-bot",
            projectId: "project-1"
          }
        }
      });
    });

    test("an org app's audit event carries no project", async () => {
      const server = await buildServer({ deleteGitHubApp: async () => summary({ projectId: null }) });
      app = server.app;

      await app.inject({ method: "DELETE", url: `/api/v1/github-apps/${APP_ID}` });

      const [, input] = server.record.mock.calls[0] as [unknown, Record<string, unknown>];
      expect(input).not.toHaveProperty("projectId");
      expect(input.event).toMatchObject({ metadata: { projectId: null } });
    });

    test("a refused delete answers with the service's message and is not audited", async () => {
      const server = await buildServer({
        deleteGitHubApp: async () => {
          throw new RuleViolationError({
            message: 'Cannot delete GitHub App "deploy-bot" while it is in use by 2 connections.'
          });
        }
      });
      app = server.app;

      const res = await app.inject({ method: "DELETE", url: `/api/v1/github-apps/${APP_ID}` });

      expect(res.statusCode).toBe(400);
      expect(res.json()).toMatchObject({
        message: 'Cannot delete GitHub App "deploy-bot" while it is in use by 2 connections.'
      });
      expect(server.record).not.toHaveBeenCalled();
    });

    test("a missing app is a 404", async () => {
      const server = await buildServer({
        deleteGitHubApp: async () => {
          throw new EntityNotFoundError({ message: `GitHub App with id ${APP_ID} not found in this organization` });
        }
      });
      app = server.app;

      const res = await app.inject({ method: "DELETE", url: `/api/v1/github-apps/${APP_ID}` });

      expect(res.statusCode).toBe(404);
    });

    test("an id that is not a UUID is refused before the service", async () => {
      const server = await buildServer({});
      app = server.app;

      const res = await app.inject({ method: "DELETE", url: "/api/v1/github-apps/not-a-uuid" });

      expect(res.statusCode).toBe(422);
      expect(server.gitHubAppsService.deleteGitHubApp).not.toHaveBeenCalled();
    });
  });

  describe("POST /manifest/initiate", () => {
    const BODY = { name: "deploy-bot", installState: "install-state" };

    test("passes the body with the cloud default and returns the state, manifest and action URL", async () => {
      const server = await buildServer({
        initiateManifestCreation: async () => ({
          state: "signed-state",
          manifest: { name: "deploy-bot", public: false },
          githubActionUrl: "https://github.com/settings/apps/new?state=signed-state"
        })
      });
      app = server.app;

      const res = await app.inject({ method: "POST", url: "/api/v1/github-apps/manifest/initiate", body: BODY });

      expect(res.statusCode).toBe(200);
      expect(res.json()).toEqual({
        state: "signed-state",
        manifest: { name: "deploy-bot", public: false },
        githubActionUrl: "https://github.com/settings/apps/new?state=signed-state"
      });
      expect(server.gitHubAppsService.initiateManifestCreation).toHaveBeenCalledWith(
        { ...BODY, instanceType: "cloud" },
        REQUEST_ACTOR
      );
    });

    test("refuses a gateway and a gateway pool together", async () => {
      const server = await buildServer({});
      app = server.app;

      const res = await app.inject({
        method: "POST",
        url: "/api/v1/github-apps/manifest/initiate",
        body: {
          ...BODY,
          gatewayId: "11111111-1111-4111-8111-111111111111",
          gatewayPoolId: "22222222-2222-4222-8222-222222222222"
        }
      });

      expect(res.statusCode).toBe(422);
      expect(res.body).toContain("Cannot specify both a gateway and a gateway pool");
      expect(server.gitHubAppsService.initiateManifestCreation).not.toHaveBeenCalled();
    });
  });

  describe("GET /manifest/callback", () => {
    const CALLBACK_ACTOR = { orgId: ORG_ID, principal: { type: "user", id: "user-2" } };

    test("needs no session: redirects and audits the creation on the actor the service rebuilt from the state", async () => {
      const server = await buildServer(
        {
          handleManifestCallback: async () => ({
            redirectUrl: "https://app.example.com/organizations/org/app-connections?gitHubAppId=x",
            gitHubApp: summary({ host: "github.acme.internal", instanceType: "server" }),
            actor: CALLBACK_ACTOR
          })
        },
        { authMode: null }
      );
      app = server.app;

      const res = await app.inject({ method: "GET", url: "/api/v1/github-apps/manifest/callback?code=abc&state=xyz" });

      expect(res.statusCode).toBe(302);
      expect(res.headers.location).toBe("https://app.example.com/organizations/org/app-connections?gitHubAppId=x");
      expect(server.record).toHaveBeenCalledTimes(1);
      expect(server.record).toHaveBeenCalledWith(CALLBACK_ACTOR, {
        projectId: "project-1",
        ipAddress: AUDIT_INFO.ipAddress,
        userAgent: AUDIT_INFO.userAgent,
        userAgentType: AUDIT_INFO.userAgentType,
        event: {
          type: EventType.CREATE_GITHUB_APP,
          metadata: {
            gitHubAppId: APP_ID,
            name: "deploy-bot",
            appId: "123456",
            slug: "deploy-bot",
            owner: "acme",
            host: "github.acme.internal",
            instanceType: "server",
            projectId: "project-1"
          }
        }
      });
    });

    test("hands the service a session builder that goes through the actor context service", async () => {
      const server = await buildServer({
        handleManifestCallback: async (...args: never[]) => {
          const [{ sessionActorFor }] = args as unknown as [
            { sessionActorFor: (principal: unknown, orgId: string) => Promise<unknown> }
          ];
          const actor = await sessionActorFor({ type: "user", id: "user-2" }, ORG_ID);
          return { redirectUrl: "https://app.example.com", gitHubApp: summary({ projectId: null }), actor };
        }
      });
      app = server.app;

      await app.inject({ method: "GET", url: "/api/v1/github-apps/manifest/callback?code=abc&state=xyz" });

      expect(server.gitHubAppsService.handleManifestCallback).toHaveBeenCalledWith(
        expect.objectContaining({ code: "abc", state: "xyz" })
      );
      expect(server.forSession).toHaveBeenCalledWith({ principal: { type: "user", id: "user-2" }, orgId: ORG_ID });
      const [, input] = server.record.mock.calls[0] as [unknown, Record<string, unknown>];
      expect(input).not.toHaveProperty("projectId");
    });

    test("a refused callback answers with the service's error and is not audited", async () => {
      const server = await buildServer({
        handleManifestCallback: async () => {
          throw new RuleViolationError({ message: "Invalid actor provided", name: "Get permission" });
        }
      });
      app = server.app;

      const res = await app.inject({ method: "GET", url: "/api/v1/github-apps/manifest/callback?code=abc&state=xyz" });

      expect(res.statusCode).toBe(400);
      expect(res.json()).toMatchObject({ message: "Invalid actor provided", error: "Get permission" });
      expect(server.record).not.toHaveBeenCalled();
    });

    test("requires both the code and the state", async () => {
      const server = await buildServer({});
      app = server.app;

      const res = await app.inject({ method: "GET", url: "/api/v1/github-apps/manifest/callback?code=abc" });

      expect(res.statusCode).toBe(422);
      expect(server.gitHubAppsService.handleManifestCallback).not.toHaveBeenCalled();
    });
  });
});
