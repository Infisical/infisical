import { actorContext, userPrincipal } from "@app/domains/platform/organizations/ce/testing/actor-context-fixture";
import { TEST_AUTH_SECRET } from "@app/domains/platform/user-accounts/ce/testing/build-user-accounts";
import { AuthMethod } from "@app/lib/auth/actor-types";
import { computePkceChallenge, OauthGrantType } from "@app/lib/auth/oauth";
import { crypto } from "@app/lib/crypto/cryptography";

import { buildOauthServer } from "./build-oauth-server";

export const MCP_RESOURCE = "https://app.example.com/api/mcp";
export const REDIRECT_URI = "https://agent.example.com/callback";
export const PUBLIC_CLIENT_ID = "https://claude.example.com/oauth/metadata.json";
export const CODE_VERIFIER = "a".repeat(43);
export const MCP_OFF_MESSAGE =
  "MCP access is turned off for the organization Acme Corp. An organization admin can turn it back on in Organization Settings.";

// Needs crypto initialized, as every test file using it does in beforeAll.
export const decodeToken = (token: string) => crypto.jwt().verify(token, TEST_AUTH_SECRET) as Record<string, unknown>;

// An org with an admin, a member and a registered redirect-flow application, and a public client's published metadata
// document. `consent` and `publicConsent` build consent input for either.
export const arrangeOauthFlow = async ({
  mcpEnabled = true,
  enforceMfa = false,
  userTokenExpiration = null
}: { mcpEnabled?: boolean; enforceMfa?: boolean; userTokenExpiration?: string | null } = {}) => {
  const server = buildOauthServer();
  const { org, settings } = server.addOrg({ mcpEnabled, enforceMfa, userTokenExpiration });
  const admin = server.userStore.add();
  await server.addMember(org.id, admin.id, { role: "admin" });
  const user = server.userStore.add();
  await server.addMember(org.id, user.id);
  const adminActor = actorContext({ principal: userPrincipal({ id: admin.id }), org });

  const { client, clientSecret } = await server.oauthClientService.createClient({
    actor: adminActor,
    name: "Acme Agent",
    grantTypes: [OauthGrantType.AuthorizationCode, OauthGrantType.RefreshToken],
    redirectUris: [REDIRECT_URI],
    accessTokenTTL: 600
  });
  server.clientMetadataDocumentClient.publish({
    clientId: PUBLIC_CLIENT_ID,
    name: "Claude",
    redirectUris: [REDIRECT_URI]
  });

  const consent = (
    overrides: Partial<Parameters<typeof server.oauthAuthorizationService.authorizeConsent>[0]> = {}
  ) => ({
    clientId: client.clientId,
    redirectUri: REDIRECT_URI,
    orgId: org.id,
    userId: user.id,
    authMethod: AuthMethod.EMAIL,
    ip: "203.0.113.1",
    ...overrides
  });

  const publicConsent = (
    overrides: Partial<Parameters<typeof server.oauthAuthorizationService.authorizeConsent>[0]> = {}
  ) =>
    consent({
      clientId: PUBLIC_CLIENT_ID,
      codeChallenge: computePkceChallenge(CODE_VERIFIER),
      codeChallengeMethod: "S256",
      scope: "secrets:describe",
      resource: MCP_RESOURCE,
      ...overrides
    });

  const codeFrom = (callbackUrl: string) => new URL(callbackUrl).searchParams.get("code") as string;

  return { ...server, org, settings, admin, adminActor, user, client, clientSecret, consent, publicConsent, codeFrom };
};
