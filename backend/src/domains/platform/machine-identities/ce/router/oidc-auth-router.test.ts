import Fastify, { FastifyInstance } from "fastify";

import { IdentityAuthMethod } from "@app/db/schemas";
import { AuthenticationRefusedError, PermissionDeniedError } from "@app/domains/lib/errors";
import { EventType } from "@app/domains/platform/audit-log-core/ce/module";
import { ActorType } from "@app/lib/auth/actor-types";
import { fastifyErrHandler } from "@app/server/plugins/error-handler";
import { serializerCompiler, validatorCompiler, ZodTypeProvider } from "@app/server/plugins/fastify-zod";

import { registerOidcAuthRouter } from "./oidc-auth-router";

vi.mock("@app/lib/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));

vi.mock("@app/lib/config/env", () => ({
  getConfig: () => ({ OTEL_TELEMETRY_COLLECTION_ENABLED: false }),
  getOriginalConfig: () => ({})
}));

const IDENTITY = { id: "identity-1", name: "oidc-identity", orgId: "org-1" };
const LOGIN_BODY = { identityId: IDENTITY.id, jwt: "header.payload.signature" };
const SYSTEM_CONTEXT = { principal: { type: "platform" } };
const OIDC_AUTH = { id: "oidc-1", identityId: IDENTITY.id, accessTokenTTL: 3600, accessTokenMaxTTL: 7200 };

const buildServer = async (login: () => Promise<unknown>) => {
  const app = Fastify({ logger: false }).withTypeProvider<ZodTypeProvider>();
  app.setValidatorCompiler(validatorCompiler);
  app.setSerializerCompiler(serializerCompiler);
  app.decorate("identityLoginRateLimit", async () => {});
  await app.register(fastifyErrHandler);
  const deps = {
    oidcAuthService: { login: vi.fn().mockImplementation(login) },
    auditLogRecorderService: { record: vi.fn() },
    actorContextService: { system: vi.fn().mockResolvedValue(SYSTEM_CONTEXT) },
    telemetry: { record: vi.fn() },
    loginTelemetry: { recordLogin: vi.fn() }
  };
  await app.register(registerOidcAuthRouter as never, { prefix: "/api/v1/auth", ...deps });
  await app.ready();
  return { app, deps };
};

const loginWith = (app: FastifyInstance) =>
  app.inject({ method: "POST", url: "/api/v1/auth/oidc-auth/login", payload: LOGIN_BODY });

const issued = (oidcTokenData: Record<string, string>) => async () => ({
  accessToken: "token",
  identityAccessToken: { id: "token-1", accessTokenTTL: 1800 },
  identity: IDENTITY,
  oidcAuth: OIDC_AUTH,
  oidcTokenData
});

describe("POST /oidc-auth/login", () => {
  let app: FastifyInstance | undefined;

  afterEach(async () => {
    await app?.close();
    app = undefined;
  });

  test("should answer the issued token's TTL and the config's max TTL and audit the login with the token's claims", async () => {
    // Setup
    const built = await buildServer(issued({ sub: "repo:acme/app" }));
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
          type: EventType.LOGIN_IDENTITY_OIDC_AUTH,
          metadata: {
            identityId: IDENTITY.id,
            identityAccessTokenId: "token-1",
            identityOidcAuthId: "oidc-1",
            oidcClaimsReceived: { sub: "repo:acme/app" }
          }
        }
      })
    );
    expect(built.deps.loginTelemetry.recordLogin).toHaveBeenCalledWith({
      identityId: IDENTITY.id,
      orgId: IDENTITY.orgId,
      authMethod: IdentityAuthMethod.OIDC_AUTH
    });
  });

  test("should record a placeholder instead of claims of 32KB or more", async () => {
    // Setup
    const built = await buildServer(issued({ blob: "x".repeat(32_768) }));
    app = built.app;

    // Action
    await loginWith(app);

    // Assert
    const [, recorded] = built.deps.auditLogRecorderService.record.mock.calls[0] as [
      unknown,
      { event: { metadata: { oidcClaimsReceived: unknown } } }
    ];
    expect(recorded.event.metadata.oidcClaimsReceived).toEqual({
      payload: "Error: Payload exceeds 32KB, provided oidc claim not recorded in audit log."
    });
  });

  test("should answer a refusal with a 401 and audit it", async () => {
    // Setup
    const built = await buildServer(async () => {
      throw new AuthenticationRefusedError({
        message: "Access denied: OIDC audience not allowed.",
        details: {
          reasonCode: "audience_not_allowed",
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
    expect(built.deps.auditLogRecorderService.record).toHaveBeenCalledWith(
      SYSTEM_CONTEXT,
      expect.objectContaining({
        event: {
          type: EventType.LOGIN_IDENTITY_OIDC_AUTH_FAILED,
          metadata: {
            identityId: IDENTITY.id,
            reasonCode: "audience_not_allowed",
            message: "Access denied: OIDC audience not allowed."
          }
        }
      })
    );
  });

  test("should answer a subject mismatch with a 403 and not audit it", async () => {
    // Setup
    const built = await buildServer(async () => {
      throw new PermissionDeniedError({ message: "Access denied: OIDC subject not allowed." });
    });
    app = built.app;

    // Action
    const response = await loginWith(app);

    // Assert
    expect(response.statusCode).toBe(403);
    expect(response.json()).toMatchObject({ message: "Access denied: OIDC subject not allowed." });
    expect(built.deps.auditLogRecorderService.record).not.toHaveBeenCalled();
  });
});
