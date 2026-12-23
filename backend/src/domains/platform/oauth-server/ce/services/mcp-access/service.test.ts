import { OrgMembershipStatus } from "@app/db/schemas";
import { AuthenticationRefusedError, EntityNotFoundError, PermissionDeniedError } from "@app/domains/lib/errors";
import { OrgPermissionActions, OrgPermissionSubjects } from "@app/domains/platform/organizations/ce/module";
import { actorContext, userPrincipal } from "@app/domains/platform/organizations/ce/testing/actor-context-fixture";
import { crypto } from "@app/lib/crypto/cryptography";

import { OauthAuthorization, OauthAuthorizationResource } from "../../models/oauth-authorization";
import {
  arrangeOauthFlow,
  CODE_VERIFIER,
  MCP_OFF_MESSAGE,
  PUBLIC_CLIENT_ID,
  REDIRECT_URI
} from "../../testing/oauth-flow-fixture";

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

describe("McpAccessService.assertOrgMcpAccess", () => {
  test("should allow an org with MCP access on and refuse one with it off, by name", async () => {
    // Setup
    const on = await arrangeOauthFlow();
    const off = await arrangeOauthFlow({ mcpEnabled: false });

    // Action
    const allowed = on.mcpAccessService.assertOrgMcpAccess(on.adminActor);
    const refused = off.mcpAccessService.assertOrgMcpAccess(off.adminActor);

    // Assert
    await expect(allowed).resolves.toBeUndefined();
    await expect(refused).rejects.toThrow(new PermissionDeniedError({ message: MCP_OFF_MESSAGE }));
  });

  test("should refuse an org that no longer exists", async () => {
    // Setup
    const { mcpAccessService, organizationsService, adminActor, org } = await arrangeOauthFlow();
    organizationsService.settings.delete(org.id);

    // Action
    const result = mcpAccessService.assertOrgMcpAccess(adminActor);

    // Assert
    await expect(result).rejects.toThrow(
      new EntityNotFoundError({ message: `Organization with ID '${org.id}' not found` })
    );
  });

  // Every tool call in one request checks this, so the org is read once per request.
  test("should read the org once per actor context", async () => {
    // Setup
    const { mcpAccessService, organizationsService, adminActor, org } = await arrangeOauthFlow();
    const read = vi.spyOn(organizationsService, "findOrganizationSettings");

    // Action
    await mcpAccessService.assertOrgMcpAccess(adminActor);
    await mcpAccessService.assertOrgMcpAccess(adminActor);
    await mcpAccessService.assertOrgMcpAccess(actorContext({ principal: adminActor.principal, org: adminActor.org }));

    // Assert
    expect(read.mock.calls).toEqual([[org.id], [org.id]]);
  });
});

describe("McpAccessService.listMcpConnections", () => {
  test("should list the org's MCP connections, with the member and the client each was issued to", async () => {
    // Setup
    const { oauthAuthorizationService, mcpAccessService, publicConsent, adminActor, user, userStore, sessionStore } =
      await arrangeOauthFlow();
    await oauthAuthorizationService.authorizeConsent(publicConsent());
    const [session] = await sessionStore.listByUser(user.id);
    const member = (await userStore.findById(user.id))?.toJSON();

    // Action
    const result = await mcpAccessService.listMcpConnections({
      actor: adminActor,
      offset: 0,
      limit: 20,
      search: "claude"
    });

    // Assert
    expect(result).toEqual({
      totalCount: 1,
      connections: [
        {
          id: session.id,
          clientId: PUBLIC_CLIENT_ID,
          clientName: "Claude",
          scopes: ["secrets:describe"],
          createdAt: expect.any(Date) as unknown,
          lastUsedAt: expect.any(Date) as unknown,
          isOrgMember: true,
          user: {
            id: user.id,
            email: member?.email ?? null,
            username: member?.username,
            firstName: member?.firstName ?? null,
            lastName: member?.lastName ?? null
          }
        }
      ]
    });
  });

  test.each([
    { case: "an active member", membership: {}, expected: true },
    { case: "a deactivated member", membership: { isActive: false }, expected: false },
    { case: "an invited member", membership: { status: OrgMembershipStatus.Invited }, expected: false },
    { case: "someone removed from the org", membership: null, expected: false }
  ])(
    "should list and revoke a connection whose user is $case, saying whether they are a member",
    async ({ membership, expected }) => {
      // Setup
      const { mcpAccessService, oauthAuthorizationStore, sessionService, userStore, addMember, adminActor, org } =
        await arrangeOauthFlow();
      const connected = userStore.add({ email: "connected@example.com" });
      if (membership) await addMember(org.id, connected.id, membership);
      const session = await sessionService.createSession({
        userId: connected.id,
        ip: "203.0.113.1",
        userAgent: `Infisical OAuth - ${PUBLIC_CLIENT_ID}`
      });
      await oauthAuthorizationStore.insert(
        OauthAuthorization.create({
          sessionId: session.id,
          orgId: org.id,
          clientName: "Claude",
          scopes: ["secrets:describe"],
          resource: OauthAuthorizationResource.Mcp
        })
      );

      // Action
      const { connections } = await mcpAccessService.listMcpConnections({
        actor: adminActor,
        offset: 0,
        limit: 20
      });
      const revoked = await mcpAccessService.revokeMcpConnection({
        actor: adminActor,
        connectionId: session.id
      });

      // Assert
      expect(connections).toEqual([revoked]);
      expect(revoked).toMatchObject({
        id: session.id,
        clientId: PUBLIC_CLIENT_ID,
        isOrgMember: expected,
        user: { id: connected.id, email: "connected@example.com" }
      });
    }
  );

  test("should leave out another org's connections", async () => {
    // Setup
    const { oauthAuthorizationService, mcpAccessService, publicConsent, adminActor, addOrg, addMember, user } =
      await arrangeOauthFlow();
    const { org: otherOrg } = addOrg({ name: "Other Corp" });
    await addMember(otherOrg.id, user.id);
    await oauthAuthorizationService.authorizeConsent(publicConsent({ orgId: otherOrg.id }));

    // Action
    const result = await mcpAccessService.listMcpConnections({ actor: adminActor, offset: 0, limit: 20 });

    // Assert
    expect(result).toEqual({ connections: [], totalCount: 0 });
  });

  test("should refuse a member who cannot edit the org's settings", async () => {
    // Setup
    const { mcpAccessService, user, org } = await arrangeOauthFlow();
    const memberActor = actorContext({ principal: userPrincipal({ id: user.id }), org });

    // Action
    const result = mcpAccessService.listMcpConnections({ actor: memberActor, offset: 0, limit: 20 });

    // Assert
    await expect(result).rejects.toBeInstanceOf(PermissionDeniedError);
    await expect(result).rejects.toMatchObject({
      denial: { action: OrgPermissionActions.Edit, subject: OrgPermissionSubjects.Settings }
    });
  });
});

describe("McpAccessService.revokeMcpConnection", () => {
  const connect = async () => {
    const context = await arrangeOauthFlow();
    const { callbackUrl } = await context.oauthAuthorizationService.authorizeConsent(context.publicConsent());
    const tokens = await context.oauthTokenService.redeemAuthorizationCode({
      clientId: PUBLIC_CLIENT_ID,
      code: context.codeFrom(callbackUrl),
      redirectUri: REDIRECT_URI,
      codeVerifier: CODE_VERIFIER
    });
    const [session] = await context.sessionStore.listByUser(context.user.id);
    return { ...context, tokens, connectionId: session.id };
  };

  test("should delete the connection's session, so its refresh token stops working and it leaves the list", async () => {
    // Setup
    const { oauthTokenService, mcpAccessService, adminActor, connectionId, tokens, user } = await connect();

    // Action
    const connection = await mcpAccessService.revokeMcpConnection({ actor: adminActor, connectionId });

    // Assert
    expect(connection).toMatchObject({ id: connectionId, clientName: "Claude", user: { id: user.id } });
    await expect(
      oauthTokenService.refreshTokens({
        clientId: PUBLIC_CLIENT_ID,
        refreshToken: tokens.refreshToken as string
      })
    ).rejects.toBeInstanceOf(AuthenticationRefusedError);
    expect((await mcpAccessService.listMcpConnections({ actor: adminActor, offset: 0, limit: 20 })).totalCount).toBe(0);
  });

  test("should refuse a member who cannot edit the org's settings, leaving the connection", async () => {
    // Setup
    const { mcpAccessService, adminActor, connectionId, user, org } = await connect();
    const memberActor = actorContext({ principal: userPrincipal({ id: user.id }), org });

    // Action
    const result = mcpAccessService.revokeMcpConnection({ actor: memberActor, connectionId });

    // Assert
    await expect(result).rejects.toBeInstanceOf(PermissionDeniedError);
    expect((await mcpAccessService.listMcpConnections({ actor: adminActor, offset: 0, limit: 20 })).totalCount).toBe(1);
  });

  test.each([
    { case: "is in another org", otherOrg: true, raced: false },
    { case: "was revoked a moment ago", otherOrg: false, raced: true }
  ])("should not find a connection that $case", async ({ otherOrg, raced }) => {
    // Setup
    const context = await connect();
    const { mcpAccessService, adminActor, connectionId, sessionService, addOrg, addMember, admin } = context;
    let actor = adminActor;
    if (otherOrg) {
      const { org } = addOrg({ name: "Other Corp" });
      await addMember(org.id, admin.id, { role: "admin" });
      actor = actorContext({ principal: adminActor.principal, org });
    }
    if (raced) vi.spyOn(sessionService, "revokeSession").mockResolvedValue(false);

    // Action
    const result = mcpAccessService.revokeMcpConnection({ actor, connectionId });

    // Assert
    await expect(result).rejects.toThrow(
      new EntityNotFoundError({ message: `MCP connection with ID '${connectionId}' not found` })
    );
  });

  test("should not find a connection revoked twice, so the second revoke records nothing", async () => {
    // Setup
    const { mcpAccessService, adminActor, connectionId } = await connect();
    await mcpAccessService.revokeMcpConnection({ actor: adminActor, connectionId });

    // Action
    const again = mcpAccessService.revokeMcpConnection({ actor: adminActor, connectionId });

    // Assert
    await expect(again).rejects.toThrow(
      new EntityNotFoundError({ message: `MCP connection with ID '${connectionId}' not found` })
    );
  });
});
