import { OrgMembershipStatus } from "@app/db/schemas";
import { EventType } from "@app/domains/platform/audit-log-core/ce/module";
import { AuthMethod, AuthTokenType } from "@app/lib/auth/actor-types";
import { crypto } from "@app/lib/crypto/cryptography";

import { ProviderAuthResult } from "../../models/provider-auth";
import { arrangeSignIn, claimsOf } from "../../testing/arrange-sign-in";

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

describe("SessionIssuanceService.issueUserTokens", () => {
  test("should record the sign-in on the org and cap both tokens at the org's session lifetime", async () => {
    // Setup
    const accounts = arrangeSignIn();
    const user = accounts.userStore.add();
    const org = accounts.addOrg();
    await accounts.addMember(org.id, user.id);
    accounts.organizationStore.setUserTokenExpiration(org.id, "2h");

    // Action
    const tokens = await accounts.sessionIssuanceService.issueUserTokens({
      userId: user.id,
      ip: "10.0.0.1",
      userAgent: "Mozilla/5.0",
      organizationId: org.id,
      authMethod: AuthMethod.GITHUB
    });

    // Assert
    const access = claimsOf(tokens.access) as { exp: number; iat: number };
    const refresh = claimsOf(tokens.refresh) as { exp: number; iat: number };
    expect(access.exp - access.iat).toBe(2 * 60 * 60);
    expect(refresh.exp - refresh.iat).toBe(2 * 60 * 60);
    expect(accounts.orgMembership(org.id, user.id)?.lastLoginAuthMethod).toBe(AuthMethod.GITHUB);
  });

  test("should issue an unscoped session with the instance lifetimes", async () => {
    // Setup
    const accounts = arrangeSignIn();
    const user = accounts.userStore.add();

    // Action
    const tokens = await accounts.sessionIssuanceService.issueUserTokens({
      userId: user.id,
      ip: "10.0.0.1",
      userAgent: "Mozilla/5.0",
      authMethod: AuthMethod.EMAIL
    });

    // Assert
    const access = claimsOf(tokens.access) as { exp: number; iat: number; organizationId?: string };
    expect(access.organizationId).toBeUndefined();
    expect(access.exp - access.iat).toBe(24 * 60 * 60);
  });
});

describe("SessionIssuanceService.issueProviderSession", () => {
  test("should hand an account that still has to verify its mailbox a signup token", async () => {
    // Setup
    const accounts = arrangeSignIn();
    const user = accounts.userStore.add({ isAccepted: false, email: "ada@example.com" });

    // Action
    const result = await accounts.sessionIssuanceService.issueProviderSession({
      user,
      authMethod: AuthMethod.OKTA_SAML,
      isEmailVerified: false,
      aliasId: "alias-1",
      ip: "10.0.0.1",
      userAgent: "Mozilla/5.0",
      organizationId: "root-org",
      callbackPort: 5555,
      idpMfa: { verified: true, evidence: [], received: [] } as never
    });

    // Assert
    if (result.result !== ProviderAuthResult.SIGNUP_REQUIRED) throw new Error("expected a signup token");
    expect(result.callbackPort).toBe(5555);
    expect(result.audits).toEqual([]);
    expect(claimsOf(result.signupToken)).toMatchObject({
      authTokenType: AuthTokenType.SIGNUP_TOKEN,
      userId: user.id,
      authMethod: AuthMethod.OKTA_SAML,
      isEmailVerified: false,
      aliasId: "alias-1",
      organizationId: "root-org",
      issuingRootOrgId: "root-org",
      idpMfaOrgId: "root-org",
      email: "ada@example.com"
    });
  });

  test("should issue a session, accept a pending invitation and audit the sign-in for the org", async () => {
    // Setup
    const accounts = arrangeSignIn();
    const user = accounts.userStore.add({ email: "ada@example.com", username: "ada@example.com" });
    const org = accounts.addOrg();
    await accounts.addMember(org.id, user.id, { status: OrgMembershipStatus.Invited });
    const idpMfa = { verified: false, evidence: [], received: [] } as never;

    // Action
    const result = await accounts.sessionIssuanceService.issueProviderSession({
      user,
      authMethod: AuthMethod.OIDC,
      isEmailVerified: true,
      ip: "10.0.0.1",
      userAgent: "Mozilla/5.0",
      organizationId: org.id,
      idpMfa
    });

    // Assert
    if (result.result !== ProviderAuthResult.SESSION) throw new Error("expected a session");
    expect(claimsOf(result.tokens.access)).toMatchObject({ issuingRootOrgId: org.id, authMethod: AuthMethod.OIDC });
    expect(claimsOf(result.tokens.access).organizationId).toBeUndefined();
    expect(accounts.orgMembership(org.id, user.id)?.status).toBe(OrgMembershipStatus.Accepted);
    expect(result.audits).toEqual([
      expect.objectContaining({
        orgId: org.id,
        actor: {
          type: "user",
          metadata: { email: "ada@example.com", userId: user.id, username: "ada@example.com", authMethod: "oidc" }
        },
        event: { type: EventType.USER_LOGIN, metadata: { organizationId: org.id, authProvider: "oidc", idpMfa } }
      })
    ]);
  });

  test("should not bind a social session to the org it names", async () => {
    // Setup
    const accounts = arrangeSignIn();
    const user = accounts.userStore.add();

    // Action
    const result = await accounts.sessionIssuanceService.issueProviderSession({
      user,
      authMethod: AuthMethod.GOOGLE,
      isEmailVerified: true,
      ip: "10.0.0.1",
      userAgent: "Mozilla/5.0",
      organizationId: "default-org"
    });

    // Assert
    if (result.result !== ProviderAuthResult.SESSION) throw new Error("expected a session");
    expect(claimsOf(result.tokens.access).issuingRootOrgId).toBeUndefined();
  });
});
