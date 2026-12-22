import jwt from "jsonwebtoken";

import { seedData1 } from "@app/db/seed-data";
import { AuthMethod, AuthTokenType } from "@app/lib/auth/actor-types";
import { OauthDelegationMode } from "@app/lib/auth/oauth";

// Mints a delegated OAuth access token for the seed user (an org admin) with the given scopes. It
// reuses the same session (tokenVersionId/accessVersion) as the working jwtAuthToken, so it passes
// signature + session validation and only differs by the oauthClientId/scopes claims.
const signDelegatedToken = (
  delegationClaim: { scopes: string[] } | { delegation: OauthDelegationMode },
  tokenVersionId = seedData1.token.id
) =>
  jwt.sign(
    {
      authTokenType: AuthTokenType.ACCESS_TOKEN,
      userId: seedData1.id,
      tokenVersionId,
      authMethod: AuthMethod.EMAIL,
      organizationId: seedData1.organization.id,
      accessVersion: 1,
      oauthClientId: "oauth_client_e2e_test",
      ...delegationClaim
    },
    process.env.AUTH_SECRET ?? "something-random",
    { expiresIn: "1h" }
  );

const signOauthToken = (scopes: string[], tokenVersionId?: string) => signDelegatedToken({ scopes }, tokenVersionId);

// GET /api/v3/secrets/raw — the secret-read endpoint `infisical run` calls at runtime. This is one
// of the few routes that explicitly opts into AuthMode.OAUTH, so a delegated token can reach it; the
// secrets:read scope then narrows the (admin) ability down to read-only.
const readSecrets = async (token: string) =>
  testServer.inject({
    method: "GET",
    url: `/api/v3/secrets/raw`,
    headers: { authorization: `Bearer ${token}` },
    query: {
      workspaceId: seedData1.projectV3.id,
      environment: seedData1.environment.slug,
      secretPath: "/"
    }
  });

const createFolder = async (token: string, name: string) =>
  testServer.inject({
    method: "POST",
    url: `/api/v1/folders`,
    headers: { authorization: `Bearer ${token}` },
    body: {
      workspaceId: seedData1.projectV3.id,
      environment: seedData1.environment.slug,
      name,
      path: "/"
    }
  });

describe("OAuth delegated token scope enforcement", async () => {
  // Control: a first-party session JWT (no oauthClientId) is never scope-narrowed, so the org admin
  // can read secrets. This is the baseline the scoped cases are compared against.
  test("first-party session JWT can read secrets", async () => {
    const res = await readSecrets(jwtAuthToken);
    expect(res.statusCode).toBe(200);
  });

  test("a token scoped to secrets:read can read secrets", async () => {
    const token = signOauthToken(["secrets:read"]);
    const res = await readSecrets(token);
    expect(res.statusCode).toBe(200);
  });

  test("a token with no scopes is denied (deny-by-default)", async () => {
    const token = signOauthToken([]);
    const res = await readSecrets(token);
    // empty scopes → empty ability → CASL forbids the read
    expect(res.statusCode).toBe(403);
  });

  test("unknown scopes are dropped, leaving an empty (denied) ability", async () => {
    // Even if a token somehow carries an unrecognized scope, it must not grant anything.
    const token = signOauthToken(["secrets:read:everything", "not-a-real-scope"]);
    const res = await readSecrets(token);
    expect(res.statusCode).toBe(403);
  });

  // Surface boundary: only secret-read routes opt into AuthMode.OAUTH. A write route like folder
  // creation is JWT-only, so a delegated token is rejected at the auth layer (403) regardless of the
  // scope it carries — it never reaches the scope-narrowing in permission-building.
  test("a delegated token cannot reach a non-opted-in write route", async () => {
    const token = signOauthToken(["secrets:read"]);
    const res = await createFolder(token, "oauth-scope-write-denied");
    expect(res.statusCode).toBe(403);
  });

  // Security regression: account-management routes (TOTP, MFA, sessions, password) authenticate on
  // userId alone and never build a scope-narrowed permission. They must NOT opt into AuthMode.OAUTH,
  // so a delegated token — even minted from a valid admin session — is rejected at the auth layer.
  test("a delegated token is rejected on a JWT-only account route (GET /me/totp)", async () => {
    const token = signOauthToken(["secrets:read"]);
    const res = await testServer.inject({
      method: "GET",
      url: `/api/v1/user/me/totp`,
      headers: { authorization: `Bearer ${token}` }
    });
    expect(res.statusCode).toBe(403);
  });

  test("the same account route is reachable by the first-party session JWT", async () => {
    const res = await testServer.inject({
      method: "GET",
      url: `/api/v1/user/me/totp`,
      headers: { authorization: `Bearer ${jwtAuthToken}` }
    });
    // 200 (configured) or 404 (no TOTP set up) — the point is it is NOT 403/forbidden by auth mode.
    expect(res.statusCode).not.toBe(403);
  });

  const getCustomMigrationEnabled = async (token: string) =>
    testServer.inject({
      method: "GET",
      url: `/api/v3/external-migration/custom-migration-enabled/vault`,
      headers: { authorization: `Bearer ${token}` }
    });

  // This route is gated on the org admin role alone, with no CASL check a scope could narrow.
  test("a secrets:read token from an org admin fails a role-only admin check", async () => {
    const res = await getCustomMigrationEnabled(signOauthToken(["secrets:read"]));
    expect(res.statusCode).toBe(403);
  });

  test("the first-party session JWT passes the same role-only admin check", async () => {
    const res = await getCustomMigrationEnabled(jwtAuthToken);
    expect(res.statusCode).toBe(200);
  });

  const createPamTemplate = async (token: string, name: string) =>
    testServer.inject({
      method: "POST",
      url: `/api/v1/pam/account-templates`,
      headers: { authorization: `Bearer ${token}` },
      body: { name, type: "postgres" }
    });

  // Creating a PAM template is gated on the PAM admin project role alone.
  test("a secrets:read token from a PAM admin fails a role-only project admin check", async () => {
    const res = await createPamTemplate(signOauthToken(["secrets:read"]), "oauth-scoped-template");
    expect(res.statusCode).toBe(403);
  });

  test("the first-party session JWT passes the same role-only project admin check", async () => {
    const res = await createPamTemplate(jwtAuthToken, "session-template");
    expect(res.statusCode).toBe(200);
  });

  test("a fully delegated token keeps the user's project role", async () => {
    const res = await createPamTemplate(
      signDelegatedToken({ delegation: OauthDelegationMode.Full }),
      "full-delegation-template"
    );
    expect(res.statusCode).toBe(200);
  });

  // An issued certificate or a read private key keeps authenticating after the OAuth application is revoked, so these
  // routes stay first-party. Certificate Manager's MCP tools reach the same services only through a consented MCP token.
  test.each([
    { name: "requesting a certificate", method: "POST" as const, url: "/api/v1/cert-manager/certificates", body: { profileId: "00000000-0000-4000-8000-000000000000", attributes: { commonName: "oauth.example.com", ttl: "1d" } } },
    { name: "renewing a certificate", method: "POST" as const, url: "/api/v1/cert-manager/certificates/00000000-0000-4000-8000-000000000000/renew", body: {} },
    { name: "reading a certificate's private key", method: "GET" as const, url: "/api/v1/cert-manager/certificates/00000000-0000-4000-8000-000000000000/private-key", body: undefined }
  ])("a fully delegated token is refused for $name", async ({ method, url, body }) => {
    const res = await testServer.inject({
      method,
      url,
      headers: { authorization: `Bearer ${signDelegatedToken({ delegation: OauthDelegationMode.Full })}` },
      ...(body && { body })
    });
    expect(res.statusCode, res.payload).toBe(403);
  });

  const validate = async (token: string) =>
    testServer.inject({
      method: "GET",
      url: `/api/v1/oauth/validate`,
      headers: { authorization: `Bearer ${token}` }
    });

  test("validate confirms a live delegated token", async () => {
    const res = await validate(signOauthToken(["secrets:read"]));
    expect(res.statusCode).toBe(200);
    expect(JSON.parse(res.payload)).toEqual({ active: true });
  });

  // Revocation deletes the session row, so the token's session lookup misses. Middleware reads this
  // endpoint to decide whether to obtain a fresh token, and a 404 there is indistinguishable from a
  // wrong URL, so the dead-session case has to answer 401.
  test("validate answers 401, not 404, for a revoked delegated token", async () => {
    const res = await validate(signOauthToken(["secrets:read"], "00000000-0000-0000-0000-000000000000"));
    expect(res.statusCode).toBe(401);
  });

  test("a revoked delegated token is 401 on a data route too", async () => {
    const res = await readSecrets(signOauthToken(["secrets:read"], "00000000-0000-0000-0000-000000000000"));
    expect(res.statusCode).toBe(401);
  });
});
