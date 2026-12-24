import Fastify, { FastifyInstance } from "fastify";

import { IdentityAuthMethod } from "@app/db/schemas";
import { AuthenticationRefusedError } from "@app/domains/lib/errors";
import { EventType } from "@app/domains/platform/audit-log-core/ce/module";
import { ActorType } from "@app/lib/auth/actor-types";
import { fastifyErrHandler } from "@app/server/plugins/error-handler";
import { serializerCompiler, validatorCompiler, ZodTypeProvider } from "@app/server/plugins/fastify-zod";

import { registerOciAuthRouter } from "./oci-auth-router";

vi.mock("@app/lib/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));

vi.mock("@app/lib/config/env", () => ({
  getConfig: () => ({ OTEL_TELEMETRY_COLLECTION_ENABLED: false }),
  getOriginalConfig: () => ({})
}));

const IDENTITY = { id: "identity-1", name: "oci-identity", orgId: "org-1" };
const LOGIN_BODY = {
  identityId: IDENTITY.id,
  userOcid: "ocid1.user.oc1..aaaaaaaauser",
  headers: {
    authorization: 'Signature version="1",keyId="t/u/f",signature="abc=="',
    host: "identity.us-ashburn-1.oraclecloud.com",
    date: "Mon, 01 Jan 2024 00:00:00 GMT"
  }
};
const SYSTEM_CONTEXT = { principal: { type: "platform" } };

const buildServer = async (login: () => Promise<unknown>) => {
  const app = Fastify({ logger: false }).withTypeProvider<ZodTypeProvider>();
  app.setValidatorCompiler(validatorCompiler);
  app.setSerializerCompiler(serializerCompiler);
  app.decorate("identityLoginRateLimit", async () => {});
  await app.register(fastifyErrHandler);
  const deps = {
    ociAuthService: { login: vi.fn().mockImplementation(login) },
    auditLogRecorderService: { record: vi.fn() },
    actorContextService: { system: vi.fn().mockResolvedValue(SYSTEM_CONTEXT) },
    telemetry: { record: vi.fn() },
    loginTelemetry: { recordLogin: vi.fn() }
  };
  await app.register(registerOciAuthRouter as never, { prefix: "/api/v1/auth", ...deps });
  await app.ready();
  return { app, deps };
};

const loginWith = (app: FastifyInstance) =>
  app.inject({ method: "POST", url: "/api/v1/auth/oci-auth/login", payload: LOGIN_BODY });

describe("POST /oci-auth/login", () => {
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
      ociAuth: { id: "oci-1", identityId: IDENTITY.id, accessTokenTTL: 3600, accessTokenMaxTTL: 7200 }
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
          type: EventType.LOGIN_IDENTITY_OCI_AUTH,
          metadata: { identityId: IDENTITY.id, identityAccessTokenId: "token-1", identityOciAuthId: "oci-1" }
        }
      })
    );
    expect(built.deps.ociAuthService.login).toHaveBeenCalledWith({
      ...LOGIN_BODY,
      client: expect.objectContaining({}) as object
    });
    expect(built.deps.loginTelemetry.recordLogin).toHaveBeenCalledWith({
      identityId: IDENTITY.id,
      orgId: IDENTITY.orgId,
      authMethod: IdentityAuthMethod.OCI_AUTH
    });
  });

  test("should answer a refusal with a 401 and audit it when it names the identity", async () => {
    // Setup
    const built = await buildServer(async () => {
      throw new AuthenticationRefusedError({
        message: "Access denied: OCI account username not allowed.",
        details: {
          reasonCode: "username_not_allowed",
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
      message: "Access denied: OCI account username not allowed."
    });
    expect(built.deps.auditLogRecorderService.record).toHaveBeenCalledWith(
      SYSTEM_CONTEXT,
      expect.objectContaining({
        event: {
          type: EventType.LOGIN_IDENTITY_OCI_AUTH_FAILED,
          metadata: {
            identityId: IDENTITY.id,
            reasonCode: "username_not_allowed",
            message: "Access denied: OCI account username not allowed."
          }
        }
      })
    );
  });

  test("should refuse a login with neither date nor x-date before reaching the service", async () => {
    // Setup
    const built = await buildServer(async () => ({}));
    app = built.app;

    // Action
    const response = await app.inject({
      method: "POST",
      url: "/api/v1/auth/oci-auth/login",
      payload: { ...LOGIN_BODY, headers: { ...LOGIN_BODY.headers, date: undefined } }
    });

    // Assert
    expect(response.statusCode).toBe(422);
    expect(built.deps.ociAuthService.login).not.toHaveBeenCalled();
  });
});
