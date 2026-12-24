import Fastify, { FastifyInstance } from "fastify";

import { IdentityAuthMethod } from "@app/db/schemas";
import { AuthenticationRefusedError } from "@app/domains/lib/errors";
import { EventType } from "@app/domains/platform/audit-log-core/ce/module";
import { ActorType } from "@app/lib/auth/actor-types";
import { fastifyErrHandler } from "@app/server/plugins/error-handler";
import { serializerCompiler, validatorCompiler, ZodTypeProvider } from "@app/server/plugins/fastify-zod";

import { registerAwsAuthRouter } from "./aws-auth-router";

vi.mock("@app/lib/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));

vi.mock("@app/lib/config/env", () => ({
  getConfig: () => ({ OTEL_TELEMETRY_COLLECTION_ENABLED: false }),
  getOriginalConfig: () => ({})
}));

const IDENTITY = { id: "identity-1", name: "aws-identity", orgId: "org-1" };
const LOGIN_BODY = { identityId: IDENTITY.id, iamRequestBody: "body", iamRequestHeaders: "headers" };
const SYSTEM_CONTEXT = { principal: { type: "platform" } };

const buildServer = async (login: () => Promise<unknown>) => {
  const app = Fastify({ logger: false }).withTypeProvider<ZodTypeProvider>();
  app.setValidatorCompiler(validatorCompiler);
  app.setSerializerCompiler(serializerCompiler);
  app.decorate("identityLoginRateLimit", async () => {});
  await app.register(fastifyErrHandler);
  const deps = {
    awsAuthService: { login: vi.fn().mockImplementation(login) },
    auditLogRecorderService: { record: vi.fn() },
    actorContextService: { system: vi.fn().mockResolvedValue(SYSTEM_CONTEXT) },
    telemetry: { record: vi.fn() },
    loginTelemetry: { recordLogin: vi.fn() }
  };
  await app.register(registerAwsAuthRouter as never, { prefix: "/api/v1/auth", ...deps });
  await app.ready();
  return { app, deps };
};

const loginWith = (app: FastifyInstance) =>
  app.inject({ method: "POST", url: "/api/v1/auth/aws-auth/login", payload: LOGIN_BODY });

describe("POST /aws-auth/login", () => {
  let app: FastifyInstance | undefined;

  afterEach(async () => {
    await app?.close();
    app = undefined;
  });

  test("should answer the issued token's TTL and the config's max TTL and audit the login as the identity", async () => {
    // Setup
    const built = await buildServer(async () => ({
      accessToken: "token",
      identityAccessToken: { id: "token-1", accessTokenTTL: 1800 },
      identity: IDENTITY,
      awsAuth: { id: "aws-1", identityId: IDENTITY.id, accessTokenTTL: 3600, accessTokenMaxTTL: 7200 }
    }));
    app = built.app;

    // Action
    const response = await loginWith(app);

    // Assert
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({
      accessToken: "token",
      tokenType: "Bearer",
      expiresIn: 1800,
      accessTokenMaxTTL: 7200
    });
    expect(built.deps.actorContextService.system).toHaveBeenCalledWith({ orgId: IDENTITY.orgId });
    expect(built.deps.auditLogRecorderService.record).toHaveBeenCalledWith(
      SYSTEM_CONTEXT,
      expect.objectContaining({
        actor: { type: ActorType.IDENTITY, metadata: { identityId: IDENTITY.id, name: IDENTITY.name } },
        event: {
          type: EventType.LOGIN_IDENTITY_AWS_AUTH,
          metadata: { identityId: IDENTITY.id, identityAccessTokenId: "token-1", identityAwsAuthId: "aws-1" }
        }
      })
    );
    expect(built.deps.loginTelemetry.recordLogin).toHaveBeenCalledWith({
      identityId: IDENTITY.id,
      orgId: IDENTITY.orgId,
      authMethod: IdentityAuthMethod.AWS_AUTH
    });
  });

  test("should answer a refusal with a 401 and audit it when it names the identity", async () => {
    // Setup
    const built = await buildServer(async () => {
      throw new AuthenticationRefusedError({
        message: "Access denied: AWS account ID not allowed.",
        details: {
          reasonCode: "account_id_not_allowed",
          identityId: IDENTITY.id,
          orgId: IDENTITY.orgId,
          identityName: IDENTITY.name
        }
      });
    });
    app = built.app;

    // Action
    const response = await loginWith(app);

    // Assert
    expect(response.statusCode).toBe(401);
    expect(response.json()).toMatchObject({ statusCode: 401, message: "Access denied: AWS account ID not allowed." });
    expect(response.json()).not.toHaveProperty("details");
    expect(built.deps.auditLogRecorderService.record).toHaveBeenCalledWith(
      SYSTEM_CONTEXT,
      expect.objectContaining({
        event: {
          type: EventType.LOGIN_IDENTITY_AWS_AUTH_FAILED,
          metadata: {
            identityId: IDENTITY.id,
            reasonCode: "account_id_not_allowed",
            message: "Access denied: AWS account ID not allowed."
          }
        }
      })
    );
  });

  test("should not audit a refusal that names no identity", async () => {
    // Setup
    const built = await buildServer(async () => {
      throw new AuthenticationRefusedError({ message: "Identity not found" });
    });
    app = built.app;

    // Action
    const response = await loginWith(app);

    // Assert
    expect(response.statusCode).toBe(401);
    expect(built.deps.auditLogRecorderService.record).not.toHaveBeenCalled();
  });

  test("should still answer the login when its audit cannot be recorded", async () => {
    // Setup
    const built = await buildServer(async () => ({
      accessToken: "token",
      identityAccessToken: { id: "token-1", accessTokenTTL: 1800 },
      identity: IDENTITY,
      awsAuth: { id: "aws-1", identityId: IDENTITY.id, accessTokenTTL: 3600, accessTokenMaxTTL: 7200 }
    }));
    built.deps.actorContextService.system.mockRejectedValue(new Error("org gone"));
    app = built.app;

    // Action
    const response = await loginWith(app);

    // Assert
    expect(response.statusCode).toBe(200);
  });
});
