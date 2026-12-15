import Fastify, { FastifyInstance } from "fastify";

import { IdentityAuthMethod } from "@app/db/schemas";
import { AuthenticationRefusedError } from "@app/domains/lib/errors";
import { EventType } from "@app/domains/platform/audit-log/ce/module";
import { ActorType } from "@app/lib/auth/actor-types";
import { fastifyErrHandler } from "@app/server/plugins/error-handler";
import { serializerCompiler, validatorCompiler, ZodTypeProvider } from "@app/server/plugins/fastify-zod";

import { registerTlsCertAuthRouter } from "./tls-cert-auth-router";

vi.mock("@app/lib/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));

const CERT_HEADER = "x-identity-tls-cert-auth-client-cert";

vi.mock("@app/lib/config/env", () => ({
  getConfig: () => ({
    OTEL_TELEMETRY_COLLECTION_ENABLED: false,
    IDENTITY_TLS_CERT_AUTH_CLIENT_CERTIFICATE_HEADER_KEY: "x-identity-tls-cert-auth-client-cert"
  }),
  getOriginalConfig: () => ({})
}));

const IDENTITY = { id: "identity-1", name: "tls-identity", orgId: "org-1" };
const SYSTEM_CONTEXT = { principal: { type: "platform" } };

const buildServer = async (login: () => Promise<unknown>) => {
  const app = Fastify({ logger: false }).withTypeProvider<ZodTypeProvider>();
  app.setValidatorCompiler(validatorCompiler);
  app.setSerializerCompiler(serializerCompiler);
  app.decorate("identityLoginRateLimit", async () => {});
  await app.register(fastifyErrHandler);
  const deps = {
    tlsCertAuthService: { login: vi.fn().mockImplementation(login) },
    auditLogRecorderService: { record: vi.fn() },
    actorContextService: { system: vi.fn().mockResolvedValue(SYSTEM_CONTEXT) },
    telemetry: { record: vi.fn() },
    loginTelemetry: { recordLogin: vi.fn() }
  };
  await app.register(registerTlsCertAuthRouter as never, { prefix: "/api/v1/auth", ...deps });
  await app.ready();
  return { app, deps };
};

const loginWith = (app: FastifyInstance, headers: Record<string, string>) =>
  app.inject({
    method: "POST",
    url: "/api/v1/auth/tls-cert-auth/login",
    headers,
    payload: { identityId: IDENTITY.id }
  });

describe("POST /tls-cert-auth/login", () => {
  let app: FastifyInstance | undefined;

  afterEach(async () => {
    await app?.close();
    app = undefined;
  });

  test("should hand the forwarded header to the service, answer the token and audit the login", async () => {
    // Setup
    const built = await buildServer(async () => ({
      accessToken: "token",
      identityAccessToken: { id: "token-1", accessTokenTTL: 1800 },
      identity: IDENTITY,
      tlsCertAuth: { id: "tls-1", identityId: IDENTITY.id, accessTokenTTL: 3600, accessTokenMaxTTL: 7200 }
    }));
    app = built.app;

    // Action
    const response = await loginWith(app, { [CERT_HEADER]: "encoded-chain" });

    // Assert
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({
      accessToken: "token",
      tokenType: "Bearer",
      expiresIn: 1800,
      accessTokenMaxTTL: 7200
    });
    expect(built.deps.tlsCertAuthService.login).toHaveBeenCalledWith(
      expect.objectContaining({ identityId: IDENTITY.id, clientCertificate: "encoded-chain" })
    );
    expect(built.deps.auditLogRecorderService.record).toHaveBeenCalledWith(
      SYSTEM_CONTEXT,
      expect.objectContaining({
        actor: { type: ActorType.IDENTITY, metadata: { identityId: IDENTITY.id, name: IDENTITY.name } },
        event: {
          type: EventType.LOGIN_IDENTITY_TLS_CERT_AUTH,
          metadata: { identityId: IDENTITY.id, identityAccessTokenId: "token-1", identityTlsCertAuthId: "tls-1" }
        }
      })
    );
    expect(built.deps.loginTelemetry.recordLogin).toHaveBeenCalledWith({
      identityId: IDENTITY.id,
      orgId: IDENTITY.orgId,
      authMethod: IdentityAuthMethod.TLS_CERT_AUTH
    });
  });

  test("should answer 400 without a certificate header and not call the service", async () => {
    // Setup
    const built = await buildServer(async () => ({}));
    app = built.app;

    // Action
    const response = await loginWith(app, {});

    // Assert
    expect(response.statusCode).toBe(400);
    expect(response.json()).toMatchObject({ message: "Missing TLS certificate in header" });
    expect(built.deps.tlsCertAuthService.login).not.toHaveBeenCalled();
    expect(built.deps.auditLogRecorderService.record).not.toHaveBeenCalled();
  });

  test("should answer a refusal with a 401 and audit it as a failed TLS certificate login", async () => {
    // Setup
    const built = await buildServer(async () => {
      throw new AuthenticationRefusedError({
        message: "Access denied: TLS Certificate Auth common name not allowed.",
        details: {
          reasonCode: "common_name_not_allowed",
          identityId: IDENTITY.id,
          orgId: IDENTITY.orgId,
          identityName: IDENTITY.name
        }
      });
    });
    app = built.app;

    // Action
    const response = await loginWith(app, { [CERT_HEADER]: "encoded-chain" });

    // Assert
    expect(response.statusCode).toBe(401);
    expect(built.deps.auditLogRecorderService.record).toHaveBeenCalledWith(
      SYSTEM_CONTEXT,
      expect.objectContaining({
        event: {
          type: EventType.LOGIN_IDENTITY_TLS_CERT_AUTH_FAILED,
          metadata: {
            identityId: IDENTITY.id,
            reasonCode: "common_name_not_allowed",
            message: "Access denied: TLS Certificate Auth common name not allowed."
          }
        }
      })
    );
  });
});
