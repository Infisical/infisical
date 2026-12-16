import Fastify, { FastifyInstance } from "fastify";
import jwt from "jsonwebtoken";

import { IdentityAuthMethod } from "@app/db/schemas";
import { AuthenticationRefusedError, PermissionDeniedError, RuleViolationError } from "@app/domains/lib/errors";
import { fastifyErrHandler } from "@app/server/plugins/error-handler";
import { serializerCompiler, validatorCompiler, ZodTypeProvider } from "@app/server/plugins/fastify-zod";

import { AccessTokenClaims } from "../models/access-token-claims";
import { registerIdentityAccessTokenRouter } from "./identity-access-token-router";

vi.mock("@app/lib/config/env", () => ({
  getConfig: () => ({ OTEL_TELEMETRY_COLLECTION_ENABLED: false }),
  getOriginalConfig: () => ({})
}));

const NOW = 1_700_000_000;

// Clients branch on these statuses and bodies (re-authenticate on a 401 or an expired token), so the domain refusals
// must answer exactly as the legacy service's errors did.
const buildServer = async (renew: () => Promise<never>) => {
  const app = Fastify({ logger: false }).withTypeProvider<ZodTypeProvider>();
  app.setValidatorCompiler(validatorCompiler);
  app.setSerializerCompiler(serializerCompiler);
  await app.register(fastifyErrHandler);
  await app.register(registerIdentityAccessTokenRouter as never, {
    prefix: "/api/v1/auth",
    accessTokenService: { renew: vi.fn().mockImplementation(renew), revoke: vi.fn() },
    clientCertificateHeaderKeys: {}
  });
  await app.ready();
  return app;
};

const renewWith = (app: FastifyInstance) =>
  app.inject({ method: "POST", url: "/api/v1/auth/token/renew", payload: { accessToken: "token" } });

describe("POST /token/renew", () => {
  let app: FastifyInstance | undefined;

  afterEach(async () => {
    await app?.close();
    app = undefined;
  });

  test("should answer a revoked token with a 401 Unauthorized", async () => {
    // Setup
    app = await buildServer(async () => {
      throw new AuthenticationRefusedError({ message: "Cannot renew: token has been revoked" });
    });

    // Action
    const res = await renewWith(app);

    // Assert
    expect(res.statusCode).toBe(401);
    expect(res.json()).toMatchObject({
      statusCode: 401,
      error: "UnauthorizedError",
      message: "Cannot renew: token has been revoked"
    });
  });

  test("should answer a JWT of another kind with a 400 Bad Request", async () => {
    // Setup
    app = await buildServer(async () => {
      throw new RuleViolationError({ message: "Token is not an identity access token" });
    });

    // Action
    const res = await renewWith(app);

    // Assert
    expect(res.statusCode).toBe(400);
    expect(res.json()).toMatchObject({ statusCode: 400, message: "Token is not an identity access token" });
  });

  test("should answer an untrusted IP with a 403 Forbidden", async () => {
    // Setup
    const message = "You are not allowed to access this resource from the current IP address";
    app = await buildServer(async () => {
      throw new PermissionDeniedError({ message });
    });

    // Action
    const res = await renewWith(app);

    // Assert
    expect(res.statusCode).toBe(403);
    expect(res.json()).toMatchObject({ statusCode: 403, error: "ForbiddenError", message });
  });

  test("should answer a JWT that expired after it was verified like one jwt.verify rejected", async () => {
    // Setup
    const recheck = await buildServer(async () => {
      AccessTokenClaims.restore({
        tokenId: "token-id",
        identityAccessTokenId: "token-id",
        identityId: "identity-id",
        identityName: "identity-name",
        authMethod: IdentityAuthMethod.UNIVERSAL_AUTH,
        orgId: "org-id",
        rootOrgId: "org-id",
        parentOrgId: "org-id",
        clientSecretId: "",
        numUsesLimit: 0,
        ipRestrictionEnabled: false,
        accessTokenTTL: 0,
        accessTokenMaxTTL: 0,
        accessTokenPeriod: 0,
        creationEpoch: NOW,
        identityAuth: {},
        cnf: null,
        issuedAtSeconds: NOW - 60,
        expiresAtSeconds: NOW
      }).assertNotExpired(NOW);
      throw new Error("unreachable");
    });
    app = await buildServer(async () => {
      jwt.verify(jwt.sign({ exp: NOW }, "secret"), "secret");
      throw new Error("unreachable");
    });

    // Action
    const fromRecheck = await renewWith(recheck);
    const fromVerify = await renewWith(app);
    await recheck.close();

    // Assert
    expect(fromRecheck.statusCode).toBe(403);
    expect(fromRecheck.json()).toMatchObject({
      statusCode: 403,
      error: "TokenError",
      message: "Your token has expired. Please re-authenticate."
    });
    const { reqId: recheckReqId, ...recheckBody } = fromRecheck.json<Record<string, unknown>>();
    const { reqId: verifyReqId, ...verifyBody } = fromVerify.json<Record<string, unknown>>();
    expect(recheckReqId).toBeDefined();
    expect(verifyReqId).toBeDefined();
    expect(recheckBody).toEqual(verifyBody);
  });
});
