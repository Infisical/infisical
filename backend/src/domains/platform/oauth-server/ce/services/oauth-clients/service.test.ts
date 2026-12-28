import { createMongoAbility, MongoAbility } from "@casl/ability";

import { EntityNotFoundError, PermissionDeniedError, RuleViolationError } from "@app/domains/lib/errors";
import { ActorPermission } from "@app/domains/platform/access-control/ce/module";
import {
  OrgPermissionActions,
  OrgPermissionSsoActions,
  OrgPermissionSubjects
} from "@app/domains/platform/organizations/ce/module";
import { actorContext, userPrincipal } from "@app/domains/platform/organizations/ce/testing/actor-context-fixture";
import { OauthGrantType } from "@app/lib/auth/oauth";
import { crypto } from "@app/lib/crypto/cryptography";

import { OauthClient } from "../../models/oauth-client";
import { buildOauthServer } from "../../testing/build-oauth-server";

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

const REDIRECT_URI = "https://agent.example.com/callback";

const redirectClient = {
  name: "Acme Agent",
  grantTypes: [OauthGrantType.AuthorizationCode, OauthGrantType.RefreshToken],
  redirectUris: [REDIRECT_URI]
};

const exchangeClient = {
  name: "Acme Federation",
  grantTypes: [OauthGrantType.TokenExchange],
  redirectUris: [],
  tokenExchangeAudience: "api://mcp",
  tokenExchangeIdpSatisfiesMfa: true
};

// Manages OAuth applications but cannot edit the org's SSO configuration.
const oauthManager = createMongoAbility<MongoAbility>([
  {
    action: [
      OrgPermissionActions.Read,
      OrgPermissionActions.Create,
      OrgPermissionActions.Edit,
      OrgPermissionActions.Delete
    ],
    subject: OrgPermissionSubjects.OauthClients
  },
  { action: [OrgPermissionSsoActions.Read], subject: OrgPermissionSubjects.Sso }
]);

const arrange = ({ role = "admin", ability }: { role?: string; ability?: MongoAbility } = {}) => {
  const server = buildOauthServer();
  const { org } = server.addOrg();
  const user = server.userStore.add();
  void server.addMember(org.id, user.id, { role });
  if (ability) {
    server.orgPermissionService.getOrgPermission = async () =>
      ActorPermission.of({ rules: ability.rules, usesNewPrivilegeSystem: true }) as never;
  }
  const actor = () => actorContext({ principal: userPrincipal({ id: user.id }), org });

  // A session the client's tokens would be issued on.
  const clientSession = (sessionUserAgent: string) =>
    server.sessionService.createSession({ userId: user.id, ip: "203.0.113.1", userAgent: sessionUserAgent });

  return { ...server, org, user, actor, clientSession };
};

describe("OauthClientService.createClient", () => {
  test("should register a client and return a secret that only its hash is kept for", async () => {
    // Setup
    const { oauthClientService, oauthClientStore, actor, org } = arrange();

    // Action
    const { client, clientSecret } = await oauthClientService.createClient({ actor: actor(), ...redirectClient });

    // Assert
    const stored = await oauthClientStore.findByClientId(client.clientId);
    expect(stored?.orgId).toBe(org.id);
    expect(stored?.toJSON().clientSecretPrefix).toBe(clientSecret.slice(0, 4));
    expect(JSON.stringify(stored?.toJSON())).not.toContain(clientSecret);
    expect(await stored?.verifySecret(clientSecret)).toBe(true);
  });

  test("should refuse an actor who cannot create OAuth applications", async () => {
    // Setup
    const { oauthClientService, oauthClientStore, actor, org } = arrange({ role: "member" });

    // Action
    const result = oauthClientService.createClient({ actor: actor(), ...redirectClient });

    // Assert
    await expect(result).rejects.toBeInstanceOf(PermissionDeniedError);
    expect(await oauthClientStore.listByOrgId(org.id)).toEqual([]);
  });

  test("should refuse a token exchange client to an actor who cannot edit the org's SSO configuration", async () => {
    // Setup
    const { oauthClientService, actor } = arrange({ ability: oauthManager });

    // Action
    const redirect = await oauthClientService.createClient({ actor: actor(), ...redirectClient });
    const result = oauthClientService.createClient({ actor: actor(), ...exchangeClient });

    // Assert
    await expect(result).rejects.toThrow(
      new PermissionDeniedError({
        message:
          "You do not have permission to register an OAuth application that uses token exchange. Applications using the 'urn:ietf:params:oauth:grant-type:token-exchange' grant turn tokens from your organization's identity provider into Infisical user tokens, so managing them also requires permission to edit the organization's SSO configuration."
      })
    );
    expect(redirect.client.name).toBe("Acme Agent");
  });

  test("should refuse a token exchange client when the org cannot verify subject tokens, in the words of the org's admin", async () => {
    // Setup
    const { oauthClientService, oauthClientStore, subjectTokenVerifier, actor, org } = arrange();
    subjectTokenVerifier.blockers.set(org.id, "Set up OIDC SSO for your organization first.");

    // Action
    const result = oauthClientService.createClient({ actor: actor(), ...exchangeClient });

    // Assert
    await expect(result).rejects.toThrow(
      new RuleViolationError({ message: "Set up OIDC SSO for your organization first." })
    );
    expect(await oauthClientStore.listByOrgId(org.id)).toEqual([]);
  });

  test("should refuse an access token lifetime longer than a login session", async () => {
    // Setup
    const { oauthClientService, actor } = arrange();

    // Action
    const result = oauthClientService.createClient({ actor: actor(), ...redirectClient, accessTokenTTL: 86401 });

    // Assert
    await expect(result).rejects.toBeInstanceOf(RuleViolationError);
  });

  describe("OAuth applications per org cap", () => {
    const seedClient = (store: ReturnType<typeof arrange>["oauthClientStore"], orgId: string) =>
      store.insert(
        OauthClient.register({ orgId, ...redirectClient, clientSecretHash: "hash", clientSecretPrefix: "ab12" })
      );

    test("should refuse a client past the cap counted across the org and its sub-orgs", async () => {
      // Setup
      const { oauthClientService, oauthClientStore, licenseService, actor, org } = arrange();
      licenseService.setPlan(org.id, { platformOauthClientsPerOrgLimit: 2 });
      oauthClientStore.placeOrg("sub-org-id", org.id);
      await seedClient(oauthClientStore, org.id);
      await seedClient(oauthClientStore, "sub-org-id");

      // Action
      const result = oauthClientService.createClient({ actor: actor(), ...redirectClient });

      // Assert
      await expect(result).rejects.toMatchObject({
        name: "ResourceLimitExceeded",
        message:
          "Your organization and its sub-organizations already have the maximum of 2 OAuth applications. Delete OAuth applications you no longer use before creating another."
      });
      expect(await oauthClientStore.listByOrgId(org.id)).toHaveLength(1);
    });

    test("should allow a client up to the cap, ignoring other orgs' clients", async () => {
      // Setup
      const { oauthClientService, oauthClientStore, licenseService, actor, org } = arrange();
      licenseService.setPlan(org.id, { platformOauthClientsPerOrgLimit: 2 });
      await seedClient(oauthClientStore, org.id);
      await seedClient(oauthClientStore, "other-org-id");

      // Action
      await oauthClientService.createClient({ actor: actor(), ...redirectClient });

      // Assert
      expect(await oauthClientStore.listByOrgId(org.id)).toHaveLength(2);
    });

    test("should skip the count when the plan has no cap", async () => {
      // Setup
      const { oauthClientService, oauthClientStore, actor } = arrange();
      const count = vi.spyOn(oauthClientStore, "countInOrgTree");

      // Action
      await oauthClientService.createClient({ actor: actor(), ...redirectClient });

      // Assert
      expect(count).not.toHaveBeenCalled();
    });
  });
});

describe("OauthClientService reads", () => {
  test("should list and get only the actor's org's clients", async () => {
    // Setup
    const server = arrange();
    const { client } = await server.oauthClientService.createClient({ actor: server.actor(), ...redirectClient });
    const other = server.addOrg({ name: "Other Corp" });
    const otherUser = server.userStore.add();
    await server.addMember(other.org.id, otherUser.id, { role: "admin" });
    const otherActor = actorContext({ principal: userPrincipal({ id: otherUser.id }), org: other.org });

    // Action
    const listed = await server.oauthClientService.listClients(server.actor());
    const listedByOther = await server.oauthClientService.listClients(otherActor);
    const fromOther = server.oauthClientService.getClient({ actor: otherActor, clientDbId: client.id });

    // Assert
    expect(listed.map((candidate) => candidate.id)).toEqual([client.id]);
    expect(listedByOther).toEqual([]);
    await expect(fromOther).rejects.toThrow(
      new EntityNotFoundError({ message: `OAuth client with ID '${client.id}' not found` })
    );
  });
});

describe("OauthClientService.updateClient", () => {
  test("should revoke the client's sessions when the change withdraws token exchange trust", async () => {
    // Setup
    const { oauthClientService, actor, clientSession, sessionService, user } = arrange();
    const { client } = await oauthClientService.createClient({ actor: actor(), ...exchangeClient });
    const session = await clientSession(client.sessionUserAgent);

    // Action
    const updated = await oauthClientService.updateClient({
      actor: actor(),
      clientDbId: client.id,
      tokenExchangeAudience: "api://mcp-prod"
    });

    // Assert
    expect(updated.tokenExchangeAudience).toBe("api://mcp-prod");
    expect(await sessionService.findSession({ id: session.id, userId: user.id })).toBeNull();
  });

  // A retry would see no withdrawal left, so the sessions would stay valid for good.
  test("should leave the client unchanged when revoking its sessions fails", async () => {
    // Setup
    const { oauthClientService, oauthClientStore, sessionStore, actor, clientSession, sessionService, user } =
      arrange();
    const { client } = await oauthClientService.createClient({ actor: actor(), ...exchangeClient });
    const session = await clientSession(client.sessionUserAgent);
    vi.spyOn(sessionStore, "deleteByUserAgent").mockRejectedValueOnce(new Error("connection lost"));

    // Action
    const result = oauthClientService.updateClient({
      actor: actor(),
      clientDbId: client.id,
      tokenExchangeAudience: "api://mcp-prod"
    });

    // Assert
    await expect(result).rejects.toThrow("connection lost");
    expect((await oauthClientStore.findByClientId(client.clientId))?.tokenExchangeAudience).toBe("api://mcp");
    expect(await sessionService.findSession({ id: session.id, userId: user.id })).not.toBeNull();
  });

  // A redirect-flow client carries no audience, and renaming it must not sign its users out.
  test("should keep the client's sessions when the change withdraws nothing", async () => {
    // Setup
    const { oauthClientService, actor, clientSession, sessionService, user } = arrange();
    const { client: exchange } = await oauthClientService.createClient({ actor: actor(), ...exchangeClient });
    const { client: redirect } = await oauthClientService.createClient({ actor: actor(), ...redirectClient });
    const exchangeSession = await clientSession(exchange.sessionUserAgent);
    const redirectSession = await clientSession(redirect.sessionUserAgent);

    // Action
    await oauthClientService.updateClient({ actor: actor(), clientDbId: exchange.id, name: "Renamed" });
    await oauthClientService.updateClient({ actor: actor(), clientDbId: redirect.id, description: "Our agent" });

    // Assert
    expect(await sessionService.findSession({ id: exchangeSession.id, userId: user.id })).not.toBeNull();
    expect(await sessionService.findSession({ id: redirectSession.id, userId: user.id })).not.toBeNull();
  });

  test("should refuse an invalid configuration and leave the client as it was", async () => {
    // Setup
    const { oauthClientService, oauthClientStore, actor } = arrange();
    const { client } = await oauthClientService.createClient({ actor: actor(), ...redirectClient });

    // Action
    const result = oauthClientService.updateClient({ actor: actor(), clientDbId: client.id, redirectUris: [] });

    // Assert
    await expect(result).rejects.toBeInstanceOf(RuleViolationError);
    expect((await oauthClientStore.findByClientId(client.clientId))?.redirectUris).toEqual([REDIRECT_URI]);
  });

  test("should refuse a change to token exchange trust to an actor who cannot edit the org's SSO configuration", async () => {
    // Setup
    const server = arrange();
    const { client } = await server.oauthClientService.createClient({ actor: server.actor(), ...exchangeClient });
    server.orgPermissionService.getOrgPermission = async () =>
      ActorPermission.of({ rules: oauthManager.rules, usesNewPrivilegeSystem: true }) as never;

    // Action
    const audience = server.oauthClientService.updateClient({
      actor: server.actor(),
      clientDbId: client.id,
      tokenExchangeAudience: "api://other"
    });
    const renamed = await server.oauthClientService.updateClient({
      actor: server.actor(),
      clientDbId: client.id,
      name: "Renamed"
    });

    // Assert
    await expect(audience).rejects.toThrow(
      "You do not have permission to change the token exchange configuration of an OAuth application."
    );
    expect(renamed.tokenExchangeAudience).toBe("api://mcp");
  });

  test("should apply the change to the row as it stands, keeping a secret rotated since it was read", async () => {
    // Setup
    const { oauthClientService, oauthClientStore, actor } = arrange();
    const { client } = await oauthClientService.createClient({ actor: actor(), ...redirectClient });
    const { clientSecret } = await oauthClientService.rotateClientSecret({ actor: actor(), clientDbId: client.id });

    // Action
    await oauthClientService.updateClient({ actor: actor(), clientDbId: client.id, name: "Renamed" });

    // Assert
    const stored = await oauthClientStore.findByClientId(client.clientId);
    expect(stored?.name).toBe("Renamed");
    expect(await stored?.verifySecret(clientSecret)).toBe(true);
  });
});

describe("OauthClientService.deleteClient", () => {
  test("should delete the client and revoke its sessions", async () => {
    // Setup
    const { oauthClientService, oauthClientStore, actor, clientSession, sessionService, user } = arrange();
    const { client } = await oauthClientService.createClient({ actor: actor(), ...redirectClient });
    const session = await clientSession(client.sessionUserAgent);
    const otherSession = await clientSession("Mozilla/5.0");

    // Action
    const deleted = await oauthClientService.deleteClient({ actor: actor(), clientDbId: client.id });

    // Assert
    expect(deleted.id).toBe(client.id);
    expect(await oauthClientStore.findByClientId(client.clientId)).toBeNull();
    expect(await sessionService.findSession({ id: session.id, userId: user.id })).toBeNull();
    expect(await sessionService.findSession({ id: otherSession.id, userId: user.id })).not.toBeNull();
  });

  // A retry would find no client left to revoke for.
  test("should keep the client when revoking its sessions fails", async () => {
    // Setup
    const { oauthClientService, oauthClientStore, sessionStore, actor, clientSession, sessionService, user } =
      arrange();
    const { client } = await oauthClientService.createClient({ actor: actor(), ...redirectClient });
    const session = await clientSession(client.sessionUserAgent);
    vi.spyOn(sessionStore, "deleteByUserAgent").mockRejectedValueOnce(new Error("connection lost"));

    // Action
    const result = oauthClientService.deleteClient({ actor: actor(), clientDbId: client.id });

    // Assert
    await expect(result).rejects.toThrow("connection lost");
    expect(await oauthClientStore.findByClientId(client.clientId)).not.toBeNull();
    expect(await sessionService.findSession({ id: session.id, userId: user.id })).not.toBeNull();
  });

  test("should refuse an actor who cannot delete OAuth applications", async () => {
    // Setup
    const server = arrange();
    const { client } = await server.oauthClientService.createClient({ actor: server.actor(), ...redirectClient });
    server.orgPermissionService.getOrgPermission = async () =>
      ActorPermission.of({
        rules: [{ action: [OrgPermissionActions.Read], subject: OrgPermissionSubjects.OauthClients }],
        usesNewPrivilegeSystem: true
      }) as never;

    // Action
    const result = server.oauthClientService.deleteClient({ actor: server.actor(), clientDbId: client.id });

    // Assert
    await expect(result).rejects.toBeInstanceOf(PermissionDeniedError);
    expect(await server.oauthClientStore.findByClientId(client.clientId)).not.toBeNull();
  });
});

describe("OauthClientService.rotateClientSecret", () => {
  test("should replace the secret and revoke the sessions of a token exchange client", async () => {
    // Setup
    const { oauthClientService, oauthClientStore, actor, clientSession, sessionService, user } = arrange();
    const { client, clientSecret: oldSecret } = await oauthClientService.createClient({
      actor: actor(),
      ...exchangeClient
    });
    const session = await clientSession(client.sessionUserAgent);

    // Action
    const { clientSecret } = await oauthClientService.rotateClientSecret({ actor: actor(), clientDbId: client.id });

    // Assert
    const stored = await oauthClientStore.findByClientId(client.clientId);
    expect(await stored?.verifySecret(clientSecret)).toBe(true);
    expect(await stored?.verifySecret(oldSecret)).toBe(false);
    expect(await sessionService.findSession({ id: session.id, userId: user.id })).toBeNull();
  });

  test("should keep the old secret when revoking a token exchange client's sessions fails", async () => {
    // Setup
    const { oauthClientService, oauthClientStore, sessionStore, actor, clientSession, sessionService, user } =
      arrange();
    const { client, clientSecret: oldSecret } = await oauthClientService.createClient({
      actor: actor(),
      ...exchangeClient
    });
    const session = await clientSession(client.sessionUserAgent);
    vi.spyOn(sessionStore, "deleteByUserAgent").mockRejectedValueOnce(new Error("connection lost"));

    // Action
    const result = oauthClientService.rotateClientSecret({ actor: actor(), clientDbId: client.id });

    // Assert
    await expect(result).rejects.toThrow("connection lost");
    expect(await (await oauthClientStore.findByClientId(client.clientId))?.verifySecret(oldSecret)).toBe(true);
    expect(await sessionService.findSession({ id: session.id, userId: user.id })).not.toBeNull();
  });

  // A redirect-flow client's tokens came from a user's consent, which the old secret could not have given.
  test("should keep the sessions of a redirect-flow client", async () => {
    // Setup
    const { oauthClientService, actor, clientSession, sessionService, user } = arrange();
    const { client } = await oauthClientService.createClient({ actor: actor(), ...redirectClient });
    const session = await clientSession(client.sessionUserAgent);

    // Action
    await oauthClientService.rotateClientSecret({ actor: actor(), clientDbId: client.id });

    // Assert
    expect(await sessionService.findSession({ id: session.id, userId: user.id })).not.toBeNull();
  });

  test("should refuse to rotate a token exchange client's secret for an actor who cannot edit the org's SSO configuration", async () => {
    // Setup
    const server = arrange();
    const { client } = await server.oauthClientService.createClient({ actor: server.actor(), ...exchangeClient });
    server.orgPermissionService.getOrgPermission = async () =>
      ActorPermission.of({ rules: oauthManager.rules, usesNewPrivilegeSystem: true }) as never;

    // Action
    const result = server.oauthClientService.rotateClientSecret({ actor: server.actor(), clientDbId: client.id });

    // Assert
    await expect(result).rejects.toThrow(
      "You do not have permission to rotate the secret of an OAuth application that uses token exchange."
    );
  });
});
