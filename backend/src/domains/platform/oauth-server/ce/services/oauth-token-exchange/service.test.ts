import { OrgMembershipStatus } from "@app/db/schemas";
import { AuthenticationRefusedError, ExternalSystemError } from "@app/domains/lib/errors";
import { UserAliasType } from "@app/domains/platform/user-accounts/ce/module";
import { AuthMethod } from "@app/lib/auth/actor-types";
import { OauthDelegationMode, OauthGrantType } from "@app/lib/auth/oauth";
import { crypto } from "@app/lib/crypto/cryptography";

import { OauthAuthorization, OauthAuthorizationResource } from "../../models/oauth-authorization";
import { OauthGrantRefusalCode } from "../../models/oauth-grant-refused-error";
import { OauthIssuanceFailedError } from "../../models/oauth-issuance-failed-error";
import { arrangeOauthFlow, decodeToken } from "../../testing/oauth-flow-fixture";

vi.mock("@app/lib/logger", () => ({
  logger: { info: vi.fn(), error: vi.fn(), warn: vi.fn(), debug: vi.fn() }
}));

beforeAll(async () => {
  process.env.FIPS_ENABLED = "false";
  await crypto.initialize(async () => null);
});

afterAll(() => {
  delete process.env.FIPS_ENABLED;
});

describe("OauthTokenExchangeService.exchangeSubjectToken", () => {
  const arrangeExchange = async ({
    enforceMfa = false,
    idpSatisfiesMfa = true
  }: { enforceMfa?: boolean; idpSatisfiesMfa?: boolean } = {}) => {
    const context = await arrangeOauthFlow({ enforceMfa });
    const { client: exchangeClient, clientSecret: exchangeSecret } = await context.oauthClientService.createClient({
      actor: context.adminActor,
      name: "Acme Federation",
      grantTypes: [OauthGrantType.TokenExchange],
      redirectUris: [],
      tokenExchangeAudience: "api://mcp",
      tokenExchangeIdpSatisfiesMfa: idpSatisfiesMfa
    });
    context.userAliasStore.add(context.user.id, {
      aliasType: UserAliasType.OIDC,
      externalId: "idp-subject",
      orgId: context.org.id,
      isEmailVerified: true
    });
    context.subjectTokenVerifier.accept("subject-token", {
      orgId: context.org.id,
      audience: "api://mcp",
      subject: "idp-subject"
    });
    const exchange = (subjectToken = "subject-token") =>
      context.oauthTokenExchangeService.exchangeSubjectToken({
        clientId: exchangeClient.clientId,
        clientSecret: exchangeSecret,
        subjectToken,
        ip: "203.0.113.1"
      });
    return { ...context, exchangeClient, exchangeSecret, exchange };
  };

  test("should issue an access token carrying the user's own permissions, and what the audit event records", async () => {
    // Setup
    const { exchange, exchangeClient, user, org } = await arrangeExchange();

    // Action
    const result = await exchange();

    // Assert
    expect(decodeToken(result.accessToken)).toMatchObject({
      oauthClientId: exchangeClient.clientId,
      userId: user.id,
      organizationId: org.id,
      authMethod: AuthMethod.OIDC,
      isMfaVerified: true,
      delegation: OauthDelegationMode.Full
    });
    expect(decodeToken(result.accessToken)).not.toHaveProperty("scopes");
    expect(result.expiresIn).toBe(86400);
    expect(result.audit).toMatchObject({
      orgId: org.id,
      user: { id: user.id, email: user.email, username: user.username },
      client: { id: exchangeClient.id, clientId: exchangeClient.clientId, name: "Acme Federation" },
      subjectExternalId: "idp-subject"
    });
  });

  test("should refuse a subject token the verifier does not accept", async () => {
    // Setup
    const { exchange } = await arrangeExchange();

    // Action
    const result = exchange("forged-token");

    // Assert
    await expect(result).rejects.toBeInstanceOf(AuthenticationRefusedError);
  });

  // The caller can do nothing about the org's identity provider, so its words are passed on as a server error.
  test("should report an identity provider that cannot be reached as an issuance failure, with its message", async () => {
    // Setup
    const { exchange, subjectTokenVerifier } = await arrangeExchange();
    subjectTokenVerifier.failure = new ExternalSystemError({ message: "The OIDC provider could not be reached." });

    // Action
    const result = exchange();

    // Assert
    await expect(result).rejects.toThrow(
      new OauthIssuanceFailedError({ message: "The OIDC provider could not be reached." })
    );
  });

  test("should refuse a subject who has not signed in through the org's OIDC SSO yet", async () => {
    // Setup
    const { exchange, subjectTokenVerifier, org } = await arrangeExchange();
    subjectTokenVerifier.accept("stranger-token", { orgId: org.id, audience: "api://mcp", subject: "stranger" });

    // Action
    const result = exchange("stranger-token");

    // Assert
    await expect(result).rejects.toThrow(
      "The user this token identifies has not signed in to Infisical through your organization's OIDC SSO yet."
    );
  });

  test.each([
    [
      "invited",
      { status: OrgMembershipStatus.Invited },
      "The user this token identifies has been invited to this application's organization but has not joined it yet."
    ],
    [
      "deactivated",
      { isActive: false },
      "The membership of the user this token identifies has been deactivated in this organization, so an application cannot act on their behalf."
    ]
  ])("should refuse a subject whose membership is %s", async (_case, membership, message) => {
    // Setup
    const { exchange, subjectTokenVerifier, userStore, userAliasStore, addMember, org } = await arrangeExchange();
    const member = userStore.add();
    await addMember(org.id, member.id, membership);
    userAliasStore.add(member.id, {
      aliasType: UserAliasType.OIDC,
      externalId: "member-subject",
      orgId: org.id,
      isEmailVerified: true
    });
    subjectTokenVerifier.accept("member-token", { orgId: org.id, audience: "api://mcp", subject: "member-subject" });

    // Action
    const result = exchange("member-token");

    // Assert
    await expect(result).rejects.toThrow(new AuthenticationRefusedError({ message }));
  });

  test("should refuse a user the org requires MFA of, unless the application relies on an identity provider that enforces it", async () => {
    // Setup
    const untrusting = await arrangeExchange({ enforceMfa: true, idpSatisfiesMfa: false });
    const trusting = await arrangeExchange({ enforceMfa: true, idpSatisfiesMfa: true });

    // Action
    const issued = await trusting.exchange();
    const refused = untrusting.exchange();

    // Assert
    await expect(refused).rejects.toThrow("Multi-factor authentication is required for this user");
    expect(issued.accessToken).toBeTruthy();
  });

  test("should refuse a client that is not registered for token exchange", async () => {
    // Setup
    const { oauthTokenExchangeService, client, clientSecret } = await arrangeExchange();

    // Action
    const result = oauthTokenExchangeService.exchangeSubjectToken({
      clientId: client.clientId,
      clientSecret,
      subjectToken: "subject-token",
      ip: "203.0.113.1"
    });

    // Assert
    await expect(result).rejects.toMatchObject({ code: OauthGrantRefusalCode.UnauthorizedClient });
  });

  // A rotation's sweep reaps only sessions that already exist, so one created while it ran is caught by the re-read.
  test("should refuse and revoke when the secret is rotated while the session is being created", async () => {
    // Setup
    const { exchange, exchangeClient, oauthClientService, adminActor, sessionService, sessionStore, user } =
      await arrangeExchange();
    const createSession = sessionService.createSession.bind(sessionService);
    vi.spyOn(sessionService, "createSession").mockImplementation(async (device) => {
      const session = await createSession(device);
      await oauthClientService.rotateClientSecret({ actor: adminActor, clientDbId: exchangeClient.id });
      return session;
    });

    // Action
    const result = exchange();

    // Assert
    await expect(result).rejects.toMatchObject({
      code: OauthGrantRefusalCode.InvalidClient,
      message:
        "This application's credentials or configuration changed while the token was being issued. Retry with the application's current client secret."
    });
    expect(await sessionStore.listByUser(user.id)).toEqual([]);
  });

  test("should reuse its application's session, but never one recorded as an MCP connection", async () => {
    // Setup
    const { exchange, exchangeClient, sessionService, oauthAuthorizationStore, user, org } = await arrangeExchange();
    const mcpSession = await sessionService.createSession({
      userId: user.id,
      ip: "203.0.113.1",
      userAgent: `Infisical OAuth - ${exchangeClient.clientId}`
    });
    await oauthAuthorizationStore.insert(
      OauthAuthorization.create({
        sessionId: mcpSession.id,
        orgId: org.id,
        clientName: "Acme Federation",
        scopes: ["secrets:describe"],
        resource: OauthAuthorizationResource.Mcp
      })
    );

    // Action
    const first = await exchange();
    const second = await exchange();

    // Assert
    const sessionOf = (token: string) => (decodeToken(token) as { tokenVersionId: string }).tokenVersionId;
    expect(sessionOf(first.accessToken)).not.toBe(mcpSession.id);
    expect(sessionOf(second.accessToken)).toBe(sessionOf(first.accessToken));
  });
});
