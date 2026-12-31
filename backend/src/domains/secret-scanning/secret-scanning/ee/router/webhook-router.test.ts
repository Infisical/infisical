import { createHmac, generateKeyPairSync, randomUUID } from "node:crypto";

import Fastify, { FastifyInstance } from "fastify";
import { vi } from "vitest";

import { fastifyErrHandler } from "@app/server/plugins/error-handler";
import { serializerCompiler, validatorCompiler, ZodTypeProvider } from "@app/server/plugins/fastify-zod";

import { GitLabWebHookEvent } from "../models/providers/gitlab/gitlab-secret-scanning-enums";
import { registerSecretScanningWebhookRouter } from "./webhook-router";

vi.mock("@app/lib/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));

vi.mock("@app/lib/config/env", () => ({
  getConfig: () => ({ OTEL_TELEMETRY_COLLECTION_ENABLED: false }),
  getOriginalConfig: () => ({})
}));

const { privateKey } = generateKeyPairSync("rsa", {
  modulusLength: 2048,
  publicKeyEncoding: { type: "spki", format: "pem" },
  privateKeyEncoding: { type: "pkcs1", format: "pem" }
});

const SECRET = "webhook-secret";

const sign = (body: unknown, secret = SECRET) =>
  `sha256=${createHmac("sha256", secret).update(JSON.stringify(body)).digest("hex")}`;

const PROVIDER_EVENT_METHODS = [
  "handleGitHubPush",
  "handleGitHubInstallationDeleted",
  "handleGitHubPullRequest",
  "handleGitHubCheckRunRerequested",
  "handleGitHubCheckSuiteRerequested",
  "handleGitHubCheckRunRequestedAction",
  "handleGitLabPush",
  "handleBitbucketPush"
] as const;

const githubBody = (extra: Record<string, unknown> = {}) => ({
  installation: { id: 42 },
  repository: { name: "api", full_name: "acme/api", owner: { login: "acme" } },
  ...extra
});

describe("Secret Scanning webhook routes", () => {
  let app: FastifyInstance | undefined;

  const build = async ({ isGithubRadarConfigured = true } = {}) => {
    const providerEventsService = Object.fromEntries(
      PROVIDER_EVENT_METHODS.map((name) => [name, vi.fn().mockResolvedValue(undefined)])
    ) as Record<(typeof PROVIDER_EVENT_METHODS)[number], ReturnType<typeof vi.fn>>;
    const env = {
      isGithubRadarConfigured,
      INF_APP_CONNECTION_GITHUB_RADAR_APP_ID: "123456",
      INF_APP_CONNECTION_GITHUB_RADAR_APP_PRIVATE_KEY: privateKey,
      INF_APP_CONNECTION_GITHUB_RADAR_APP_WEBHOOK_SECRET: SECRET
    };

    const server = Fastify({ logger: false }).withTypeProvider<ZodTypeProvider>();
    server.setValidatorCompiler(validatorCompiler);
    server.setSerializerCompiler(serializerCompiler);
    await server.register(fastifyErrHandler);
    await server.register(registerSecretScanningWebhookRouter as never, {
      providerEventsService,
      instanceConfigService: { getOverridableEnv: async () => ({ ...env }) }
    });
    await server.ready();
    app = server;

    const sendGitHub = (
      event: string,
      body: unknown,
      { signature = sign(body), deliveryId = randomUUID() as string } = {}
    ) =>
      server.inject({
        method: "POST",
        url: "/github",
        headers: {
          "content-type": "application/json",
          "x-github-event": event,
          "x-github-delivery": deliveryId,
          "x-hub-signature-256": signature
        },
        payload: JSON.stringify(body)
      });

    const calledMethods = () => PROVIDER_EVENT_METHODS.filter((name) => providerEventsService[name].mock.calls.length);

    return { server, env, providerEventsService, sendGitHub, calledMethods };
  };

  afterEach(async () => {
    await app?.close();
    app = undefined;
  });

  describe("POST /github", () => {
    test("should answer 404 when the GitHub app is not configured", async () => {
      // Setup
      const { sendGitHub, calledMethods } = await build({ isGithubRadarConfigured: false });

      // Action
      const res = await sendGitHub("push", githubBody({ commits: [] }));

      // Assert
      expect(res.statusCode).toBe(404);
      expect(calledMethods()).toEqual([]);
    });

    test("should pass a signed push on", async () => {
      // Setup
      const { sendGitHub, providerEventsService, calledMethods } = await build();
      const body = githubBody({ commits: [] });

      // Action
      const res = await sendGitHub("push", body);

      // Assert
      expect(res.statusCode).toBe(200);
      expect(providerEventsService.handleGitHubPush).toHaveBeenCalledWith(body);
      expect(calledMethods()).toEqual(["handleGitHubPush"]);
    });

    test("should pass a deleted installation's ID on", async () => {
      // Setup
      const { sendGitHub, providerEventsService, calledMethods } = await build();

      // Action
      const res = await sendGitHub("installation", githubBody({ action: "deleted" }));

      // Assert
      expect(res.statusCode).toBe(200);
      expect(providerEventsService.handleGitHubInstallationDeleted).toHaveBeenCalledWith(42);
      expect(calledMethods()).toEqual(["handleGitHubInstallationDeleted"]);
    });

    test.each([
      { event: "pull_request", action: "opened", method: "handleGitHubPullRequest" as const },
      { event: "pull_request", action: "synchronize", method: "handleGitHubPullRequest" as const },
      { event: "pull_request", action: "reopened", method: "handleGitHubPullRequest" as const },
      { event: "check_run", action: "rerequested", method: "handleGitHubCheckRunRerequested" as const },
      { event: "check_suite", action: "rerequested", method: "handleGitHubCheckSuiteRerequested" as const },
      { event: "check_run", action: "requested_action", method: "handleGitHubCheckRunRequestedAction" as const }
    ])("should pass $event.$action on with the delivery ID", async ({ event, action, method }) => {
      // Setup
      const { sendGitHub, providerEventsService, calledMethods } = await build();
      const body = githubBody({ action });

      // Action
      const res = await sendGitHub(event, body, { deliveryId: "delivery-1" });

      // Assert
      expect(res.statusCode).toBe(200);
      expect(providerEventsService[method]).toHaveBeenCalledWith(body, "delivery-1");
      expect(calledMethods()).toEqual([method]);
    });

    test("should reach nothing when the signature is wrong", async () => {
      // Setup
      const { sendGitHub, calledMethods } = await build();
      const body = githubBody({ commits: [] });

      // Action
      const res = await sendGitHub("push", body, { signature: sign(body, "not-the-secret") });

      // Assert
      expect(res.statusCode).toBe(500);
      expect(calledMethods()).toEqual([]);
    });

    test("should verify with a changed webhook secret from the next request", async () => {
      // Setup
      const { env, sendGitHub, providerEventsService } = await build();
      const body = githubBody({ commits: [] });
      await sendGitHub("push", body);
      env.INF_APP_CONNECTION_GITHUB_RADAR_APP_WEBHOOK_SECRET = "rotated-secret";

      // Action
      const withOld = await sendGitHub("push", body);
      const withNew = await sendGitHub("push", body, { signature: sign(body, "rotated-secret") });

      // Assert
      expect([withOld.statusCode, withNew.statusCode]).toEqual([500, 200]);
      expect(providerEventsService.handleGitHubPush).toHaveBeenCalledTimes(2);
    });
  });

  describe("POST /gitlab", () => {
    const HEADERS = {
      "x-gitlab-event": GitLabWebHookEvent.Push as string,
      "x-gitlab-token": "hook-token",
      "x-data-source-id": "data-source-1"
    };

    test.each([
      { name: "the event is not a push", headers: { ...HEADERS, "x-gitlab-event": "Tag Push Hook" }, status: 400 },
      { name: "there is no token", headers: { ...HEADERS, "x-gitlab-token": "" }, status: 401 },
      { name: "there is no data source ID", headers: { ...HEADERS, "x-data-source-id": "" }, status: 400 }
    ])("should answer $status when $name", async ({ headers, status }) => {
      // Setup
      const { server, calledMethods } = await build();

      // Action
      const res = await server.inject({ method: "POST", url: "/gitlab", headers, payload: {} });

      // Assert
      expect(res.statusCode).toBe(status);
      expect(calledMethods()).toEqual([]);
    });

    test("should pass a push on with its data source ID and token", async () => {
      // Setup
      const { server, providerEventsService } = await build();
      const payload = { project: { id: 7 }, commits: [] };

      // Action
      const res = await server.inject({ method: "POST", url: "/gitlab", headers: HEADERS, payload });

      // Assert
      expect(res.statusCode).toBe(200);
      expect(providerEventsService.handleGitLabPush).toHaveBeenCalledWith({
        dataSourceId: "data-source-1",
        token: "hook-token",
        payload
      });
    });
  });

  describe("POST /bitbucket", () => {
    const URL = "/bitbucket?dataSourceId=data-source-1";

    test.each([
      { name: "the signature is missing", url: URL, headers: {}, status: 422 },
      { name: "the signature has another prefix", url: URL, headers: { "x-hub-signature": "sha1=abc" }, status: 401 },
      {
        name: "the data source ID is missing",
        url: "/bitbucket",
        headers: { "x-hub-signature": "sha256=abc" },
        status: 422
      }
    ])("should answer $status when $name", async ({ url, headers, status }) => {
      // Setup
      const { server, calledMethods } = await build();

      // Action
      const res = await server.inject({ method: "POST", url, headers, payload: {} });

      // Assert
      expect(res.statusCode).toBe(status);
      expect(calledMethods()).toEqual([]);
    });

    test("should pass a push on with the unprefixed signature and the body as signed", async () => {
      // Setup
      const { server, providerEventsService } = await build();
      const payload = { repository: { full_name: "acme/api" }, push: { changes: [] } };

      // Action
      const res = await server.inject({
        method: "POST",
        url: URL,
        headers: { "x-hub-signature": "sha256=abc123" },
        payload
      });

      // Assert
      expect(res.statusCode).toBe(200);
      expect(providerEventsService.handleBitbucketPush).toHaveBeenCalledWith({
        ...payload,
        dataSourceId: "data-source-1",
        receivedSignature: "abc123",
        bodyString: JSON.stringify(payload)
      });
    });
  });
});
