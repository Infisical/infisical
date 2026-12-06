import { randomUUID } from "node:crypto";

import { Knex } from "knex";

import { AccessScope, OrgMembershipRole, TableName } from "@app/db/schemas";
import { setupIntegration } from "@app/domains/lib/testing/integration";
import { AuthMethod, AuthTokenType } from "@app/lib/auth/actor-types";
import type { AuthModeJwtTokenPayload } from "@app/services/auth/auth-type";

import { buildUserAccountsModule } from "../../testing/user-accounts-module";

// Counts the statements a call sends. The integration harness resolves replicaNode() to the same client.
const countQueries = async <T>(db: Knex, fn: () => Promise<T>): Promise<{ result: T; queries: number }> => {
  let queries = 0;
  const listener = () => {
    queries += 1;
  };
  db.on("query", listener);
  try {
    const result = await fn();
    return { result, queries };
  } finally {
    db.off("query", listener);
  }
};

describe("SessionService on Postgres", () => {
  const h = setupIntegration();

  const signedIn = async (claims: Partial<AuthModeJwtTokenPayload> = {}) => {
    const { sessionService } = buildUserAccountsModule(h.db);
    const user = await h.factories.user();
    const session = await sessionService.createSession({ userId: user.id, ip: "127.0.0.1", userAgent: randomUUID() });
    const token: AuthModeJwtTokenPayload = {
      authTokenType: AuthTokenType.ACCESS_TOKEN,
      authMethod: AuthMethod.EMAIL,
      userId: user.id,
      tokenVersionId: session.id,
      accessVersion: session.accessVersion,
      ...claims
    };
    return { sessionService, user, session, token };
  };

  // The per-request check runs on every user request, so its statement count is part of the contract.
  test("should check a token with no org in 2 queries and a root-org token in 4", async () => {
    // Setup
    const org = await h.factories.organization();
    const unscoped = await signedIn();
    const scoped = await signedIn({ organizationId: org.id });
    await h.factories.orgMembership({ orgId: org.id, userId: scoped.user.id });

    // Action
    const noOrg = await countQueries(h.db, () => unscoped.sessionService.authenticateAccessToken(unscoped.token));
    const rootOrg = await countQueries(h.db, () => scoped.sessionService.authenticateAccessToken(scoped.token));

    // Assert
    expect(noOrg.queries).toBe(2);
    expect(noOrg.result.orgId).toBe("");
    expect(rootOrg.queries).toBe(4);
    expect(rootOrg.result).toMatchObject({ orgId: org.id, rootOrgId: org.id, parentOrgId: org.id });
    expect(rootOrg.result.user.id).toBe(scoped.user.id);
  });

  test("should check a sub-org token in 5 queries", async () => {
    // Setup
    const root = await h.factories.organization();
    const subOrg = await h.factories.organization({ rootOrgId: root.id, parentOrgId: root.id });
    const { sessionService, user, token } = await signedIn({ organizationId: root.id, subOrganizationId: subOrg.id });
    await h.factories.orgMembership({ orgId: root.id, userId: user.id });
    await h.factories.orgMembership({ orgId: subOrg.id, userId: user.id });

    // Action
    const { result, queries } = await countQueries(h.db, () => sessionService.authenticateAccessToken(token));

    // Assert
    expect(queries).toBe(5);
    expect(result).toMatchObject({ orgId: subOrg.id, rootOrgId: root.id, parentOrgId: root.id });
  });

  test("should let a member in through a group and refuse a stranger", async () => {
    // Setup
    const org = await h.factories.organization();
    const viaGroup = await signedIn({ organizationId: org.id });
    const stranger = await signedIn({ organizationId: org.id });
    const [group] = await h
      .db(TableName.Groups)
      .insert({ orgId: org.id, name: `group-${randomUUID()}`, slug: `group-${randomUUID()}` })
      .returning("*");
    await h.db(TableName.UserGroupMembership).insert({ groupId: group.id, userId: viaGroup.user.id, isPending: false });
    const [membership] = await h
      .db(TableName.Membership)
      .insert({ scope: AccessScope.Organization, scopeOrgId: org.id, actorGroupId: group.id, isActive: true })
      .returning("*");
    await h.db(TableName.MembershipRole).insert({ membershipId: membership.id, role: OrgMembershipRole.Member });

    // Action
    const found = await viaGroup.sessionService.authenticateAccessToken(viaGroup.token);
    const refused = await stranger.sessionService.authenticateAccessToken(stranger.token).catch((err: Error) => err);

    // Assert
    expect(found.orgId).toBe(org.id);
    expect((refused as Error).message).toBe("User not member of organization");
  });
});
