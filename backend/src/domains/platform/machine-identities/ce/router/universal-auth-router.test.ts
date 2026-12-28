import Fastify, { FastifyInstance } from "fastify";

import { IdentityAuthMethod } from "@app/db/schemas";
import { AuthenticationRefusedError } from "@app/domains/lib/errors";
import { EventType } from "@app/domains/platform/audit-log-core/ce/module";
import { ActorType } from "@app/lib/auth/actor-types";
import { fastifyErrHandler } from "@app/server/plugins/error-handler";
import { serializerCompiler, validatorCompiler, ZodTypeProvider } from "@app/server/plugins/fastify-zod";

import { registerUniversalAuthRouter } from "./universal-auth-router";

vi.mock("@app/lib/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));

vi.mock("@app/lib/config/env", () => ({
  getConfig: () => ({ OTEL_TELEMETRY_COLLECTION_ENABLED: false }),
  getOriginalConfig: () => ({})
}));

const IDENTITY = { id: "identity-1", name: "ua-identity", orgId: "org-1" };
const LOGIN_BODY = { clientId: "client-1", clientSecret: "secret" };
const SYSTEM_CONTEXT = { principal: { type: "platform" } };

const loggedIn = async () => ({
  accessToken: "token",
  identityAccessToken: { id: "token-1", toJSON: () => ({ accessTokenTTL: 600, accessTokenMaxTTL: 1200 }) },
  identity: IDENTITY,
  universalAuth: { id: "ua-1", identityId: IDENTITY.id },
  clientSecret: { id: "secret-1" }
});

const buildServer = async (login: () => Promise<unknown>) => {
  const app = Fastify({ logger: false }).withTypeProvider<ZodTypeProvider>();
  app.setValidatorCompiler(validatorCompiler);
  app.setSerializerCompiler(serializerCompiler);
  await app.register(fastifyErrHandler);
  const deps = {
    universalAuthService: { login: vi.fn().mockImplementation(login) },
    auditLogRecorderService: { record: vi.fn() },
    actorContextService: { system: vi.fn().mockResolvedValue(SYSTEM_CONTEXT) },
    telemetry: { record: vi.fn() },
    loginTelemetry: { recordLogin: vi.fn() }
  };
  await app.register(registerUniversalAuthRouter as never, { prefix: "/api/v1/auth", ...deps });
  await app.ready();
  return { app, deps };
};

const loginWith = (app: FastifyInstance) =>
  app.inject({ method: "POST", url: "/api/v1/auth/universal-auth/login", payload: LOGIN_BODY });

describe("POST /universal-auth/login", () => {
  let app: FastifyInstance | undefined;

  afterEach(async () => {
    await app?.close();
    app = undefined;
  });

  test("should answer the token with the issued token's TTLs and audit the login as the identity", async () => {
    // Setup
    const built = await buildServer(loggedIn);
    app = built.app;

    // Action
    const response = await loginWith(app);

    // Assert
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({
      accessToken: "token",
      tokenType: "Bearer",
      expiresIn: 600,
      accessTokenMaxTTL: 1200
    });
    expect(built.deps.auditLogRecorderService.record).toHaveBeenCalledWith(
      SYSTEM_CONTEXT,
      expect.objectContaining({
        actor: { type: ActorType.IDENTITY, metadata: { identityId: IDENTITY.id, name: IDENTITY.name } },
        event: {
          type: EventType.LOGIN_IDENTITY_UNIVERSAL_AUTH,
          metadata: {
            clientSecretId: "secret-1",
            identityId: IDENTITY.id,
            identityAccessTokenId: "token-1",
            identityUniversalAuthId: "ua-1"
          }
        }
      })
    );
    expect(built.deps.loginTelemetry.recordLogin).toHaveBeenCalledWith({
      identityId: IDENTITY.id,
      orgId: IDENTITY.orgId,
      authMethod: IdentityAuthMethod.UNIVERSAL_AUTH
    });
  });

  test("should answer a refusal with a 401 and audit it with the client ID when it names the identity", async () => {
    // Setup
    const built = await buildServer(async () => {
      throw new AuthenticationRefusedError({
        message: "Invalid credentials",
        details: {
          reasonCode: "invalid_client_secret",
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
    expect(response.json()).toMatchObject({ statusCode: 401, message: "Invalid credentials" });
    expect(built.deps.auditLogRecorderService.record).toHaveBeenCalledWith(
      SYSTEM_CONTEXT,
      expect.objectContaining({
        event: {
          type: EventType.LOGIN_IDENTITY_UNIVERSAL_AUTH_FAILED,
          metadata: {
            clientId: LOGIN_BODY.clientId,
            identityId: IDENTITY.id,
            reasonCode: "invalid_client_secret",
            message: "Invalid credentials"
          }
        }
      })
    );
  });

  test("should not audit an unknown client ID", async () => {
    // Setup
    const built = await buildServer(async () => {
      throw new AuthenticationRefusedError({
        message: "Invalid credentials",
        details: { reasonCode: "client_id_not_found" }
      });
    });
    app = built.app;

    // Action
    const response = await loginWith(app);

    // Assert
    expect(response.statusCode).toBe(401);
    expect(built.deps.auditLogRecorderService.record).not.toHaveBeenCalled();
  });
});
