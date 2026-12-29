import crypto from "node:crypto";
import http from "node:http";
import { AddressInfo } from "node:net";

import cookie from "@fastify/cookie";
import Fastify, { FastifyInstance } from "fastify";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import { custom, Issuer } from "openid-client";

import { ProviderAuthResult } from "@app/domains/platform/user-accounts/ce/module";
import { fastifyErrHandler } from "@app/server/plugins/error-handler";
import { serializerCompiler, validatorCompiler, ZodTypeProvider } from "@app/server/plugins/fastify-zod";

import { registerOidcSignInRouter } from "./oidc-sign-in-router";

vi.mock("@app/lib/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));

vi.mock("@app/lib/config/env", () => ({
  getConfig: () => ({
    OTEL_TELEMETRY_COLLECTION_ENABLED: false,
    HTTPS_ENABLED: false,
    SITE_URL: "http://app.test",
    isCloud: false
  }),
  getOriginalConfig: () => ({})
}));

const EXPIRED = "Your OIDC login session has expired or was not started. Start the login again.";

const createRedisDouble = () => {
  const data = new Map<string, string>();
  return {
    data,
    get: async (key: string) => data.get(key) ?? null,
    set: async (key: string, value: string) => {
      data.set(key, value);
      return "OK";
    },
    del: async (keys: string | string[]) => {
      [keys].flat().forEach((key) => data.delete(key));
      return 1;
    },
    expire: async () => 1
  };
};

type TStoredSession = {
  oidcAuthRequest?: { state: string; codeVerifier?: string; responseType: string };
  [key: string]: unknown;
};

type TIdp = {
  url: string;
  tokenFailures: { remaining: number; status: number; contentType: string; body: string; hangs: boolean };
  codes: Map<string, { challenge?: string }>;
  close: () => Promise<void>;
};

const startIdp = async (privateKey: CryptoKey, jwk: object): Promise<TIdp> => {
  const codes = new Map<string, { challenge?: string }>();
  const tokenFailures = {
    remaining: 0,
    status: 200,
    contentType: "text/html",
    body: "<html>maintenance</html>",
    hangs: false
  };
  let url = "";
  const respondToToken = async (body: string, res: http.ServerResponse) => {
    if (tokenFailures.remaining > 0) {
      tokenFailures.remaining -= 1;
      if (tokenFailures.hangs) return;
      res.statusCode = tokenFailures.status;
      res.setHeader("content-type", tokenFailures.contentType);
      res.end(tokenFailures.body);
      return;
    }
    const form = Object.fromEntries(new URLSearchParams(body));
    const issued = codes.get(form.code);
    const verifierMatches =
      issued?.challenge ===
      crypto
        .createHash("sha256")
        .update(form.code_verifier || "")
        .digest("base64url");
    if (!issued || (issued.challenge && !verifierMatches)) {
      res.statusCode = 400;
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ error: "invalid_grant" }));
      return;
    }
    const idToken = await new SignJWT({
      email: "alice@acme.example",
      email_verified: true,
      given_name: "Alice",
      family_name: "Admin"
    })
      .setProtectedHeader({ alg: "RS256", kid: "k1" })
      .setIssuer(url)
      .setAudience("infisical")
      .setSubject("alice-sub")
      .setIssuedAt()
      .setExpirationTime("5m")
      .sign(privateKey);
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ access_token: "access", token_type: "Bearer", id_token: idToken }));
  };
  const server = http.createServer((req, res) => {
    const requestUrl = new URL(req.url || "/", "http://idp.test");
    if (requestUrl.pathname === "/jwks") {
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ keys: [jwk] }));
      return;
    }
    if (requestUrl.pathname !== "/token") {
      res.statusCode = 404;
      res.end();
      return;
    }
    let body = "";
    req.on("data", (chunk) => {
      body += chunk;
    });
    req.on("end", () => {
      void respondToToken(body, res);
    });
  });
  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", resolve);
  });
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return {
    url,
    tokenFailures,
    codes,
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
      })
  };
};

const cookieHeader = (response: { cookies: { name: string; value: string }[] }) =>
  response.cookies.map(({ name, value }) => `${name}=${encodeURIComponent(value)}`).join("; ");

const authorizeAt = (location: string, idp: TIdp) => {
  const authorize = new URL(location);
  const code = crypto.randomBytes(8).toString("hex");
  idp.codes.set(code, { challenge: authorize.searchParams.get("code_challenge") ?? undefined });
  return { code, state: authorize.searchParams.get("state") as string };
};

describe("OIDC sign-in router", () => {
  let app: FastifyInstance;
  let idp: TIdp;
  let redis: ReturnType<typeof createRedisDouble>;
  let signIn: ReturnType<typeof vi.fn>;
  let privateKey: CryptoKey;
  let jwk: object;

  const buildApp = async () => {
    const issuer = new Issuer({
      issuer: idp.url,
      authorization_endpoint: `${idp.url}/authorize`,
      token_endpoint: `${idp.url}/token`,
      jwks_uri: `${idp.url}/jwks`,
      code_challenge_methods_supported: ["S256"]
    });
    const client = new issuer.Client({
      client_id: "infisical",
      client_secret: "secret",
      redirect_uris: ["http://app.test/api/v1/sso/oidc/callback"],
      response_types: ["code"],
      id_token_signed_response_alg: "RS256"
    });
    client[custom.http_options] = () => ({ timeout: 500 });
    signIn = vi.fn().mockResolvedValue({
      result: ProviderAuthResult.SESSION,
      tokens: { access: "access-token", refresh: "refresh-token" },
      audits: [],
      userId: "user-1",
      newUser: null
    });
    const oidcSignInService = {
      buildLoginClient: vi.fn().mockResolvedValue({
        client,
        supportsPKCE: true,
        org: { id: "org-1", name: "acme" },
        settings: {
          allowsEmail: () => true,
          manageGroupMemberships: false,
          mfaClaimName: null,
          mfaAmrValues: null,
          groupsClaimName: "groups",
          scope: "openid email profile"
        }
      }),
      signIn,
      isManageGroupMembershipsEnabled: vi.fn()
    };

    const server = Fastify({ logger: false }).withTypeProvider<ZodTypeProvider>();
    server.setValidatorCompiler(validatorCompiler);
    server.setSerializerCompiler(serializerCompiler);
    server.decorate("redis", redis as never);
    server.decorate("cookieSigningKey", "a-cookie-signing-key-of-at-least-32-chars");
    await server.register(cookie);
    await server.register(fastifyErrHandler);
    await server.register(registerOidcSignInRouter as never, {
      prefix: "/api/v1/sso/oidc",
      oidcSignInService,
      auditLogRecorderService: { record: vi.fn() },
      actorContextService: { system: vi.fn(), forPrincipal: vi.fn() },
      signUpTelemetry: { recordSignUp: vi.fn() }
    });
    await server.ready();
    return server;
  };

  const startLogin = async () => {
    const login = await app.inject({
      method: "GET",
      url: "/api/v1/sso/oidc/login?orgSlug=acme&callbackPort=4242"
    });
    return { login, cookies: cookieHeader(login), ...authorizeAt(login.headers.location as string, idp) };
  };

  const callback = (cookies: string, code: string, state: string) =>
    app.inject({
      method: "GET",
      url: `/api/v1/sso/oidc/callback?code=${code}&state=${state}`,
      headers: { cookie: cookies }
    });

  const storedSessions = () =>
    [...redis.data.entries()].map(([key, value]) => ({ key, session: JSON.parse(value) as TStoredSession }));

  beforeAll(async () => {
    const keys = await generateKeyPair("RS256");
    privateKey = keys.privateKey;
    jwk = { ...(await exportJWK(keys.publicKey)), kid: "k1", alg: "RS256", use: "sig" };
  });

  beforeEach(async () => {
    idp = await startIdp(privateKey, jwk);
    redis = createRedisDouble();
    app = await buildApp();
  });

  afterEach(async () => {
    await app.close();
    await idp.close();
  });

  test("login persists the pending login in the session store under its own cookie", async () => {
    const { login } = await startLogin();

    expect(login.statusCode).toBe(302);
    expect(login.cookies.map(({ name }) => name)).toEqual(["oidc-session"]);
    const [{ key, session }] = storedSessions();
    expect(key.startsWith("oidc-session:")).toBe(true);
    expect(session).toMatchObject({
      oidcIdentifier: "acme",
      oidcIdentifierType: "orgSlug",
      callbackPort: "4242"
    });
    expect(session.oidcAuthRequest?.state).toBeTruthy();
    expect(session.oidcAuthRequest?.codeVerifier).toBeTruthy();
    expect(session.oidcAuthRequest?.responseType).toBe("code");
  });

  test("callback signs the user in and removes the session", async () => {
    const { cookies, code, state } = await startLogin();

    const res = await callback(cookies, code, state);

    expect(res.statusCode).toBe(302);
    expect(res.headers.location).toBe("http://app.test/login/select-organization");
    expect(res.cookies.find(({ name }) => name === "jid")?.value).toBe("refresh-token");
    expect(signIn).toHaveBeenCalledWith(expect.objectContaining({ email: "alice@acme.example", callbackPort: "4242" }));
    expect(storedSessions()).toHaveLength(0);
  });

  test("callback can be retried when the identity provider answered the token request with a non-OIDC page", async () => {
    const { cookies, code, state } = await startLogin();
    idp.tokenFailures.remaining = 1;

    const failed = await callback(cookies, code, state);
    const authRequestAfterFailure = storedSessions()[0].session.oidcAuthRequest;
    const retried = await callback(cookies, code, state);

    expect(failed.statusCode).toBe(500);
    expect(authRequestAfterFailure).toMatchObject({ state });
    expect(retried.statusCode).toBe(302);
    expect(retried.headers.location).toContain("/login/select-organization");
    expect(storedSessions()).toHaveLength(0);
  });

  test.each([
    { failure: "an HTML 503", response: { status: 503 } },
    { failure: "an empty 502", response: { status: 502, body: "" } },
    { failure: "a 429", response: { status: 429 } },
    {
      failure: "temporarily_unavailable",
      response: { status: 400, contentType: "application/json", body: '{"error":"temporarily_unavailable"}' }
    },
    { failure: "no answer before the timeout", response: { hangs: true } }
  ])("callback can be retried when the token request got $failure", async ({ response }) => {
    const { cookies, code, state } = await startLogin();
    Object.assign(idp.tokenFailures, { remaining: 1, ...response });

    const failed = await callback(cookies, code, state);
    const retried = await callback(cookies, code, state);

    expect(failed.statusCode).toBe(500);
    expect(failed.json<{ message: string }>().message).toContain("identity provider is temporarily unavailable");
    expect(retried.statusCode).toBe(302);
    expect(retried.headers.location).toContain("/login/select-organization");
    expect(storedSessions()).toHaveLength(0);
  });

  test("callback ends the login when the identity provider refused it", async () => {
    const { cookies, state } = await startLogin();

    const refused = await app.inject({
      method: "GET",
      url: `/api/v1/sso/oidc/callback?error=access_denied&state=${state}`,
      headers: { cookie: cookies }
    });

    expect(refused.statusCode).toBe(302);
    expect(refused.headers.location).toBe("/api/v1/sso/oidc/login/error");
    expect(storedSessions()[0].session.oidcAuthRequest).toBeUndefined();
  });

  test("callback after the login completed is refused with a message to start again", async () => {
    const { cookies, code, state } = await startLogin();
    await callback(cookies, code, state);

    const replay = await callback(cookies, code, state);

    expect(replay.statusCode).toBe(400);
    expect(replay.json<{ message: string }>().message).toBe(EXPIRED);
  });

  test("callback without a pending authorization request is refused and the session is removed", async () => {
    const { cookies, code, state } = await startLogin();
    const [{ key, session }] = storedSessions();
    delete session.oidcAuthRequest;
    redis.data.set(key, JSON.stringify(session));

    const res = await callback(cookies, code, state);

    expect(res.statusCode).toBe(400);
    expect(res.json<{ message: string }>().message).toBe(EXPIRED);
    expect(storedSessions()).toHaveLength(0);
  });

  test("callback with a state Infisical did not issue redirects to the login error page", async () => {
    const { cookies, code } = await startLogin();

    const res = await callback(cookies, code, "forged-state");
    const error = await app.inject({
      method: "GET",
      url: "/api/v1/sso/oidc/login/error",
      headers: { cookie: cookieHeader(res) || cookies }
    });

    expect(res.statusCode).toBe(302);
    expect(res.headers.location).toBe("/api/v1/sso/oidc/login/error");
    expect(error.statusCode).toBe(500);
    expect(error.json<{ error: string }>().error).toBe("Authentication error");
    expect(storedSessions()).toHaveLength(0);
  });

  test("callback completes a login an earlier version started, with its cookie name and issuer host key", async () => {
    const { cookies, code, state } = await startLogin();
    const [{ key, session }] = storedSessions();
    const { oidcAuthRequest } = session;
    delete session.oidcAuthRequest;
    session[`oidc:${new URL(idp.url).hostname}`] = {
      state: oidcAuthRequest?.state,
      code_verifier: oidcAuthRequest?.codeVerifier,
      response_type: oidcAuthRequest?.responseType
    };
    redis.data.set(key, JSON.stringify(session));

    const res = await callback(cookies.replace("oidc-session=", "sessionId="), code, state);

    expect(res.statusCode).toBe(302);
    expect(res.headers.location).toContain("/login/select-organization");
  });

  test("callback ignores the cookies other sign-in routers set", async () => {
    const { cookies, code, state } = await startLogin();

    const res = await callback(`sessionId=other-sso-session; ${cookies}`, code, state);

    expect(res.statusCode).toBe(302);
    expect(res.headers.location).toContain("/login/select-organization");
  });

  test("callback without authorization response parameters starts the login again", async () => {
    const { cookies, state } = await startLogin();

    const res = await app.inject({
      method: "GET",
      url: "/api/v1/sso/oidc/callback",
      headers: { cookie: cookies }
    });

    expect(res.statusCode).toBe(302);
    expect(res.headers.location).toContain(`${idp.url}/authorize`);
    expect(new URL(res.headers.location as string).searchParams.get("state")).not.toBe(state);
  });
});
