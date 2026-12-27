import Fastify, { FastifyInstance } from "fastify";

import { IdentityAuthMethod } from "@app/db/schemas";
import { AuthenticationRefusedError } from "@app/domains/lib/errors";
import { EventType } from "@app/domains/platform/audit-log-core/ce/module";
import { ActorType } from "@app/lib/auth/actor-types";
import { fastifyErrHandler } from "@app/server/plugins/error-handler";
import { serializerCompiler, validatorCompiler, ZodTypeProvider } from "@app/server/plugins/fastify-zod";

import { registerAliCloudAuthRouter } from "./alicloud-auth-router";

vi.mock("@app/lib/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));

vi.mock("@app/lib/config/env", () => ({
  getConfig: () => ({ OTEL_TELEMETRY_COLLECTION_ENABLED: false }),
  getOriginalConfig: () => ({})
}));

const IDENTITY = { id: "identity-1", name: "alicloud-identity", orgId: "org-1" };
const LOGIN_BODY = {
  identityId: IDENTITY.id,
  Action: "GetCallerIdentity",
  Format: "JSON",
  Version: "2015-04-01",
  AccessKeyId: "LTAI5tExample",
  SignatureMethod: "HMAC-SHA1",
  Timestamp: "2024-01-01T00:00:00Z",
  SignatureVersion: "1.0",
  SignatureNonce: "nonce-1",
  Signature: "c2lnbmF0dXJl"
};
const SYSTEM_CONTEXT = { principal: { type: "platform" } };

const buildServer = async (login: () => Promise<unknown>) => {
  const app = Fastify({ logger: false }).withTypeProvider<ZodTypeProvider>();
  app.setValidatorCompiler(validatorCompiler);
  app.setSerializerCompiler(serializerCompiler);
  app.decorate("identityLoginRateLimit", async () => {});
  await app.register(fastifyErrHandler);
  const deps = {
    aliCloudAuthService: { login: vi.fn().mockImplementation(login) },
    auditLogRecorderService: { record: vi.fn() },
    actorContextService: { system: vi.fn().mockResolvedValue(SYSTEM_CONTEXT) },
    telemetry: { record: vi.fn() },
    loginTelemetry: { recordLogin: vi.fn() }
  };
  await app.register(registerAliCloudAuthRouter as never, { prefix: "/api/v1/auth", ...deps });
  await app.ready();
  return { app, deps };
};

const loginWith = (app: FastifyInstance) =>
  app.inject({ method: "POST", url: "/api/v1/auth/alicloud-auth/login", payload: LOGIN_BODY });

describe("POST /alicloud-auth/login", () => {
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
      aliCloudAuth: { id: "alicloud-1", identityId: IDENTITY.id, accessTokenTTL: 3600, accessTokenMaxTTL: 7200 }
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
    expect(built.deps.auditLogRecorderService.record).toHaveBeenCalledWith(
      SYSTEM_CONTEXT,
      expect.objectContaining({
        actor: { type: ActorType.IDENTITY, metadata: { identityId: IDENTITY.id, name: IDENTITY.name } },
        event: {
          type: EventType.LOGIN_IDENTITY_ALICLOUD_AUTH,
          metadata: { identityId: IDENTITY.id, identityAccessTokenId: "token-1", identityAliCloudAuthId: "alicloud-1" }
        }
      })
    );
    expect(built.deps.aliCloudAuthService.login).toHaveBeenCalledWith({
      ...LOGIN_BODY,
      client: expect.objectContaining({}) as object
    });
    expect(built.deps.loginTelemetry.recordLogin).toHaveBeenCalledWith({
      identityId: IDENTITY.id,
      orgId: IDENTITY.orgId,
      authMethod: IdentityAuthMethod.ALICLOUD_AUTH
    });
  });

  test("should answer a refusal with a 401 and audit it when it names the identity", async () => {
    // Setup
    const built = await buildServer(async () => {
      throw new AuthenticationRefusedError({
        message: "Access denied: Alibaba Cloud account ARN not allowed.",
        details: {
          reasonCode: "arn_not_allowed",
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
    expect(response.json()).toMatchObject({
      statusCode: 401,
      message: "Access denied: Alibaba Cloud account ARN not allowed."
    });
    expect(built.deps.auditLogRecorderService.record).toHaveBeenCalledWith(
      SYSTEM_CONTEXT,
      expect.objectContaining({
        event: {
          type: EventType.LOGIN_IDENTITY_ALICLOUD_AUTH_FAILED,
          metadata: {
            identityId: IDENTITY.id,
            reasonCode: "arn_not_allowed",
            message: "Access denied: Alibaba Cloud account ARN not allowed."
          }
        }
      })
    );
  });
});
