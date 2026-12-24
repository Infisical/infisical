import cookie from "@fastify/cookie";
import Fastify, { FastifyInstance } from "fastify";

import { IdentityAuthMethod } from "@app/db/schemas";
import { AuthenticationRefusedError } from "@app/domains/lib/errors";
import { EventType } from "@app/domains/platform/audit-log-core/ce/module";
import { ActorType } from "@app/lib/auth/actor-types";
import { fastifyErrHandler } from "@app/server/plugins/error-handler";
import { serializerCompiler, validatorCompiler, ZodTypeProvider } from "@app/server/plugins/fastify-zod";

import { TLdapUser } from "../models/ldap-auth";
import { TLdapAuthenticate, TLdapBindServer } from "../services/dependencies";
import { registerLdapAuthRouter } from "./ldap-auth-router";

vi.mock("@app/lib/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));

vi.mock("@app/lib/config/env", () => ({
  getConfig: () => ({ OTEL_TELEMETRY_COLLECTION_ENABLED: false }),
  getOriginalConfig: () => ({})
}));

const directory = vi.hoisted(() => ({ servers: [] as unknown[] }));

// Stands in for the directory: "right" is the only password it accepts.
vi.mock("passport-ldapauth", () => ({
  default: class FakeLdapStrategy {
    name = "ldapauth";

    constructor(
      private readonly getOptions: (req: unknown, done: (err: unknown, options?: { server: unknown }) => void) => void,
      private readonly verify: (req: unknown, user: unknown, done: (err: unknown, user?: unknown) => void) => void
    ) {}

    authenticate(req: { body: { username: string; password: string } }) {
      const strategy = this as unknown as {
        error: (err: unknown) => void;
        fail: (challenge: unknown, status: number) => void;
        success: (user: unknown) => void;
      };
      this.getOptions(req, (err, options) => {
        if (err) return strategy.error(err);
        directory.servers.push(options?.server);
        if (req.body.password !== "right") return strategy.fail({ message: "Invalid username/password" }, 401);
        return this.verify(req, { uid: req.body.username, mail: `${req.body.username}@example.com` }, (e, user) =>
          e ? strategy.error(e) : strategy.success(user)
        );
      });
    }
  }
}));

const IDENTITY = { id: "8a1f3a52-9a1c-4bb8-9f3b-0d6a2f1a8c11", name: "ldap-identity", orgId: "org-1" };
const SYSTEM_CONTEXT = { principal: { type: "platform" } };
const BIND_SERVER: TLdapBindServer = {
  url: "ldap://8.8.8.8:389",
  bindDN: "cn=admin,dc=example",
  bindCredentials: "admin-pass",
  searchBase: "dc=example",
  searchFilter: "(uid={{username}})"
};

const issued = (ldapUser: TLdapUser) => ({
  accessToken: "token",
  identityAccessToken: { id: "token-1", accessTokenTTL: 1800 },
  identity: IDENTITY,
  ldapAuth: { identityId: IDENTITY.id, accessTokenTTL: 3600, accessTokenMaxTTL: 7200 },
  ldapUser
});

const buildServer = async (login: (input: { authenticate: TLdapAuthenticate }) => Promise<unknown>) => {
  const app = Fastify({ logger: false }).withTypeProvider<ZodTypeProvider>();
  app.setValidatorCompiler(validatorCompiler);
  app.setSerializerCompiler(serializerCompiler);
  app.decorate("cookieSigningKey", "a-cookie-signing-key-of-at-least-32-chars");
  await app.register(cookie);
  await app.register(fastifyErrHandler);
  const deps = {
    ldapAuthService: { login: vi.fn().mockImplementation(login) },
    auditLogRecorderService: { record: vi.fn() },
    actorContextService: { system: vi.fn().mockResolvedValue(SYSTEM_CONTEXT) },
    telemetry: { record: vi.fn() },
    loginTelemetry: { recordLogin: vi.fn() }
  };
  await app.register(registerLdapAuthRouter as never, { prefix: "/api/v1/auth", ...deps });
  await app.ready();
  return { app, deps };
};

const loginWith = (app: FastifyInstance, payload: Record<string, unknown>) =>
  app.inject({ method: "POST", url: "/api/v1/auth/ldap-auth/login", payload });

describe("POST /ldap-auth/login", () => {
  let app: FastifyInstance | undefined;

  beforeEach(() => {
    directory.servers.length = 0;
  });

  afterEach(async () => {
    await app?.close();
    app = undefined;
  });

  test("should bind through passport to the server the service names, answer the token and audit the login", async () => {
    // Setup
    const built = await buildServer(async ({ authenticate }) => issued(await authenticate(BIND_SERVER)));
    app = built.app;

    // Action
    const response = await loginWith(app, { identityId: IDENTITY.id, username: " alice ", password: "right" });

    // Assert
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({
      accessToken: "token",
      tokenType: "Bearer",
      expiresIn: 1800,
      accessTokenMaxTTL: 7200
    });
    expect(directory.servers).toEqual([BIND_SERVER]);
    expect(built.deps.ldapAuthService.login).toHaveBeenCalledWith(
      expect.objectContaining({ identityId: IDENTITY.id, username: "alice" })
    );
    expect(built.deps.auditLogRecorderService.record).toHaveBeenCalledWith(
      SYSTEM_CONTEXT,
      expect.objectContaining({
        actor: { type: ActorType.IDENTITY, metadata: { identityId: IDENTITY.id, name: IDENTITY.name } },
        event: {
          type: EventType.LOGIN_IDENTITY_LDAP_AUTH,
          metadata: { identityId: IDENTITY.id, ldapEmail: "alice@example.com", ldapUsername: "alice" }
        }
      })
    );
    expect(built.deps.loginTelemetry.recordLogin).toHaveBeenCalledWith({
      identityId: IDENTITY.id,
      orgId: IDENTITY.orgId,
      authMethod: IdentityAuthMethod.LDAP_AUTH
    });
  });

  test("should reject a password the directory refuses as a refused bind", async () => {
    // Setup
    let bindError: unknown;
    const built = await buildServer(async ({ authenticate }) => {
      try {
        return issued(await authenticate(BIND_SERVER));
      } catch (error) {
        bindError = error;
        throw error;
      }
    });
    app = built.app;

    // Action
    const response = await loginWith(app, { identityId: IDENTITY.id, username: "alice", password: "wrong" });

    // Assert
    expect(response.statusCode).toBe(401);
    expect(bindError).toBeInstanceOf(AuthenticationRefusedError);
    expect(bindError).toMatchObject({ message: "LDAP authentication failed" });
  });

  test("should answer a refusal with a 401 and audit it as a failed LDAP login", async () => {
    // Setup
    const built = await buildServer(async () => {
      throw new AuthenticationRefusedError({
        message: "Invalid credentials",
        details: {
          reasonCode: "invalid_credentials",
          identityId: IDENTITY.id,
          orgId: IDENTITY.orgId,
          identityName: IDENTITY.name
        }
      });
    });
    app = built.app;

    // Action
    const response = await loginWith(app, { identityId: IDENTITY.id, username: "alice", password: "wrong" });

    // Assert
    expect(response.statusCode).toBe(401);
    expect(response.json()).toMatchObject({ message: "Invalid credentials" });
    expect(built.deps.auditLogRecorderService.record).toHaveBeenCalledWith(
      SYSTEM_CONTEXT,
      expect.objectContaining({
        event: {
          type: EventType.LOGIN_IDENTITY_LDAP_AUTH_FAILED,
          metadata: { identityId: IDENTITY.id, reasonCode: "invalid_credentials", message: "Invalid credentials" }
        }
      })
    );
  });

  test("should refuse a malformed identity ID before calling the service", async () => {
    // Setup
    const built = await buildServer(async () => issued({ uid: "alice" }));
    app = built.app;

    // Action
    const response = await loginWith(app, { identityId: "not-a-uuid", username: "alice", password: "right" });

    // Assert
    expect(response.statusCode).toBe(422);
    expect(JSON.stringify(response.json())).toContain("Identity ID must be a valid UUID");
    expect(built.deps.ldapAuthService.login).not.toHaveBeenCalled();
  });
});
