import { randomUUID } from "node:crypto";

import { AccessScope, OrgMembershipStatus, TableName } from "@app/db/schemas";
import { StateConflictError } from "@app/domains/lib/errors";
import { setupIntegration } from "@app/domains/lib/testing/integration";
import { sealKnexTransaction } from "@app/domains/lib/transactions";
import { EventType } from "@app/domains/platform/audit-log/ce/module";
import { crypto } from "@app/lib/crypto/cryptography";

import { UserAliasType } from "../../models/user-alias";
import { buildUserAccountsModule } from "../../testing/user-accounts-module";
import { TResolveExternalAccountInput } from "./service";

vi.mock("@app/lib/logger", () => ({
  logger: { info: vi.fn(), error: vi.fn(), warn: vi.fn(), debug: vi.fn() }
}));

const CONCURRENT_SIGN_INS = 5;

describe("FederatedAccountService on Postgres", () => {
  const h = setupIntegration();

  beforeAll(async () => {
    process.env.FIPS_ENABLED = "false";
    await crypto.initialize(async () => null);
  });

  afterAll(() => {
    delete process.env.FIPS_ENABLED;
  });

  const firstSignIn = (orgId: string, email: string): TResolveExternalAccountInput => ({
    ref: { aliasType: UserAliasType.OIDC, externalId: `subject-${email}`, orgId },
    expectedAliasId: null,
    email,
    firstName: "Ada",
    lastName: "Lovelace",
    mailboxTrust: false,
    newUser: { authMethods: [] },
    newAlias: { orgId },
    fillMissingName: true,
    skipWritesWhenStale: true
  });

  const outcomesOf = (settled: PromiseSettledResult<unknown>[]) => ({
    fulfilled: settled.filter((outcome) => outcome.status === "fulfilled"),
    rejected: settled.flatMap((outcome) => (outcome.status === "rejected" ? [outcome.reason as unknown] : []))
  });

  test("should unlink org members in the caller's transaction, so a rollback keeps their aliases", async () => {
    // Setup
    const { federatedAccountService } = buildUserAccountsModule(h.db);
    const org = await h.factories.organization();
    const user = await h.factories.user();
    await federatedAccountService.resolveExternalAccount(firstSignIn(org.id, user.username));
    const aliases = () => h.db(TableName.UserAliases).where({ userId: user.id });
    const unlink = { userIds: [user.id], orgId: org.id };

    // Action
    const rolledBack = h.db.transaction(async (trx) => {
      await federatedAccountService.within(sealKnexTransaction(trx)).unlinkFromOrg(unlink);
      throw new Error("the removal failed");
    });

    // Assert
    await expect(rolledBack).rejects.toThrow("the removal failed");
    expect(await aliases()).toHaveLength(1);
    await h.db.transaction((trx) => federatedAccountService.within(sealKnexTransaction(trx)).unlinkFromOrg(unlink));
    expect(await aliases()).toHaveLength(0);
  });

  test("should create one alias for concurrent first sign-ins to an existing account, refusing the rest", async () => {
    // Setup
    const { federatedAccountService } = buildUserAccountsModule(h.db);
    const org = await h.factories.organization();
    const user = await h.factories.user();
    const input = firstSignIn(org.id, user.username);

    // Action
    const { fulfilled, rejected } = outcomesOf(
      await Promise.allSettled(
        Array.from({ length: CONCURRENT_SIGN_INS }, () => federatedAccountService.resolveExternalAccount(input))
      )
    );

    // Assert
    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(CONCURRENT_SIGN_INS - 1);
    rejected.forEach((reason) => expect(reason).toBeInstanceOf(StateConflictError));
    const aliases = await h.db(TableName.UserAliases).where({ externalId: input.ref.externalId });
    expect(aliases).toEqual([expect.objectContaining({ userId: user.id, orgId: org.id })]);
  });

  test("should create one account and alias for concurrent first sign-ins of a new person", async () => {
    // Setup
    const { federatedAccountService } = buildUserAccountsModule(h.db);
    const org = await h.factories.organization();
    const input = firstSignIn(org.id, "first-sign-in@corp.com");

    // Action
    const { fulfilled, rejected } = outcomesOf(
      await Promise.allSettled(
        Array.from({ length: CONCURRENT_SIGN_INS }, () => federatedAccountService.resolveExternalAccount(input))
      )
    );

    // Assert
    expect(fulfilled).toHaveLength(1);
    rejected.forEach((reason) => expect(reason).toBeInstanceOf(StateConflictError));
    expect(await h.db(TableName.Users).where({ username: "first-sign-in@corp.com" })).toHaveLength(1);
    expect(await h.db(TableName.UserAliases).where({ externalId: input.ref.externalId })).toHaveLength(1);
  });

  // The lookup runs as SQL here, so the org scoping, NULL-orgId semantics of whereIn and the sub-org widening are
  // exercised rather than reasoned about.
  describe("org member lookup by SSO identifier is tenant scoped", () => {
    const userWithAlias = async (opts: {
      externalId: string;
      orgId: string | null;
      aliasType?: UserAliasType;
      isGhost?: boolean;
    }) => {
      const user = await h.factories.user({ isGhost: opts.isGhost ?? false });
      await h.db(TableName.UserAliases).insert({
        userId: user.id,
        externalId: opts.externalId,
        orgId: opts.orgId,
        aliasType: opts.aliasType ?? UserAliasType.OIDC,
        isEmailVerified: true
      });
      return user;
    };

    const queryAs = (orgId: string, identifiers: string[], rootOrgId?: string | null) =>
      buildUserAccountsModule(h.db).federatedAccountService.queryOrgMemberAccounts({ identifiers, orgId, rootOrgId });

    test("should resolve an identifier inside its own org", async () => {
      // Setup
      const org = await h.factories.organization();
      const identifier = `id-${randomUUID()}`;
      const user = await userWithAlias({ externalId: identifier, orgId: org.id });

      // Action
      const { resolved } = await queryAs(org.id, [identifier]);

      // Assert
      expect(resolved.get(identifier)?.id).toBe(user.id);
    });

    test("should not let org A resolve an identifier that belongs to org B", async () => {
      // Setup
      const orgA = await h.factories.organization();
      const orgB = await h.factories.organization();
      const identifier = `id-${randomUUID()}`;
      await userWithAlias({ externalId: identifier, orgId: orgB.id });

      // Action
      const { resolved, ambiguousIdentifiers } = await queryAs(orgA.id, [identifier]);

      // Assert
      expect(resolved.size).toBe(0);
      expect(ambiguousIdentifiers).toEqual([]);
    });

    test("should never reach a NULL-org social alias from any org", async () => {
      // Setup
      const org = await h.factories.organization();
      const identifier = `id-${randomUUID()}`;
      await userWithAlias({ externalId: identifier, orgId: null, aliasType: UserAliasType.GOOGLE });

      // Action
      const { resolved } = await queryAs(org.id, [identifier]);

      // Assert
      expect(resolved.size).toBe(0);
    });

    test("should never reach a NULL-org alias of an org-scoped type", async () => {
      // Setup
      const org = await h.factories.organization();
      const identifier = `id-${randomUUID()}`;
      await userWithAlias({ externalId: identifier, orgId: null, aliasType: UserAliasType.OIDC });

      // Action
      const { resolved } = await queryAs(org.id, [identifier]);

      // Assert
      expect(resolved.size).toBe(0);
    });

    test("should never return a ghost user even when the alias is in scope", async () => {
      // Setup
      const org = await h.factories.organization();
      const identifier = `id-${randomUUID()}`;
      await userWithAlias({ externalId: identifier, orgId: org.id, isGhost: true });

      // Action
      const { resolved } = await queryAs(org.id, [identifier]);

      // Assert
      expect(resolved.size).toBe(0);
    });

    test("should resolve only org-scoped alias types, never social ones", async () => {
      // Setup
      const org = await h.factories.organization();
      const wanted = [UserAliasType.OIDC, UserAliasType.SAML, UserAliasType.LDAP];
      const refused = [UserAliasType.GOOGLE, UserAliasType.GITHUB, UserAliasType.GITLAB];
      const ids = Object.fromEntries(
        [...wanted, ...refused].map((aliasType) => [aliasType, `id-${aliasType}-${randomUUID()}`])
      );
      // The social ones get an orgId too, so aliasType is the only thing refusing them.
      await Promise.all(
        [...wanted, ...refused].map((aliasType) =>
          userWithAlias({ externalId: ids[aliasType], orgId: org.id, aliasType })
        )
      );

      // Action
      const { resolved } = await queryAs(org.id, Object.values(ids));

      // Assert
      wanted.forEach((aliasType) => expect(resolved.has(ids[aliasType])).toBe(true));
      refused.forEach((aliasType) => expect(resolved.has(ids[aliasType])).toBe(false));
    });

    test("should let a sub-org resolve an alias held on its root org", async () => {
      // Setup
      const root = await h.factories.organization();
      const sub = await h.factories.organization({ rootOrgId: root.id, parentOrgId: root.id });
      const identifier = `id-${randomUUID()}`;
      const user = await userWithAlias({ externalId: identifier, orgId: root.id });

      // Action
      const { resolved } = await queryAs(sub.id, [identifier], root.id);

      // Assert
      expect(resolved.get(identifier)?.id).toBe(user.id);
    });

    test("should not let a root org reach down into a sub-org's alias", async () => {
      // Setup
      const root = await h.factories.organization();
      const sub = await h.factories.organization({ rootOrgId: root.id, parentOrgId: root.id });
      const identifier = `id-${randomUUID()}`;
      await userWithAlias({ externalId: identifier, orgId: sub.id });

      // Action
      const { resolved } = await queryAs(root.id, [identifier], null);

      // Assert
      expect(resolved.size).toBe(0);
    });

    test("should not let sibling sub-orgs reach each other", async () => {
      // Setup
      const root = await h.factories.organization();
      const subA = await h.factories.organization({ rootOrgId: root.id, parentOrgId: root.id });
      const subB = await h.factories.organization({ rootOrgId: root.id, parentOrgId: root.id });
      const identifier = `id-${randomUUID()}`;
      await userWithAlias({ externalId: identifier, orgId: subB.id });

      // Action
      const { resolved } = await queryAs(subA.id, [identifier], root.id);

      // Assert
      expect(resolved.size).toBe(0);
    });

    test("should resolve only the in-scope members of a mixed batch", async () => {
      // Setup
      const orgA = await h.factories.organization();
      const orgB = await h.factories.organization();
      const mine = `id-${randomUUID()}`;
      const theirs = `id-${randomUUID()}`;
      const social = `id-${randomUUID()}`;
      const mineUser = await userWithAlias({ externalId: mine, orgId: orgA.id });
      await userWithAlias({ externalId: theirs, orgId: orgB.id });
      await userWithAlias({ externalId: social, orgId: null, aliasType: UserAliasType.GITHUB });

      // Action
      const { resolved } = await queryAs(orgA.id, [mine, theirs, social]);

      // Assert
      expect([...resolved.keys()]).toEqual([mine]);
      expect(resolved.get(mine)?.id).toBe(mineUser.id);
    });

    test("should resolve the same identifier in two orgs to each org's own user", async () => {
      // Setup
      const orgA = await h.factories.organization();
      const orgB = await h.factories.organization();
      const identifier = `id-${randomUUID()}`;
      const userA = await userWithAlias({ externalId: identifier, orgId: orgA.id });
      const userB = await userWithAlias({ externalId: identifier, orgId: orgB.id });

      // Action
      const fromA = await queryAs(orgA.id, [identifier]);
      const fromB = await queryAs(orgB.id, [identifier]);

      // Assert
      expect(fromA.resolved.get(identifier)?.id).toBe(userA.id);
      expect(fromB.resolved.get(identifier)?.id).toBe(userB.id);
      // Reused identifiers across tenants are not an ambiguity: each org sees only its own.
      expect(fromA.ambiguousIdentifiers).toEqual([]);
      expect(fromB.ambiguousIdentifiers).toEqual([]);
    });
  });

  // Adoption looks the placeholder up by username with no org filter, so the org-membership guard is the only thing
  // keeping it inside one tenant.
  describe("placeholder adoption is bounded by org membership", () => {
    const placeholderFor = async (username: string, membershipOrgId?: string) => {
      const user = await h.factories.user({
        username,
        email: username,
        isAccepted: false,
        isEmailVerified: false
      });
      if (membershipOrgId) {
        const [membership] = await h
          .db(TableName.Membership)
          .insert({
            scope: AccessScope.Organization,
            actorUserId: user.id,
            scopeOrgId: membershipOrgId,
            isActive: true,
            status: OrgMembershipStatus.Invited
          })
          .returning("*");
        await h.db(TableName.MembershipRole).insert({ membershipId: membership.id, role: "member" });
      }
      return user;
    };

    const signInAs = (orgId: string, externalId: string, email: string) =>
      buildUserAccountsModule(h.db).federatedAccountService.resolveExternalAccount({
        ...firstSignIn(orgId, email),
        ref: { aliasType: UserAliasType.OIDC, externalId, orgId },
        adoptPlaceholder: { orgId, rootOrgId: orgId }
      });

    const rowOf = (userId: string) => h.db(TableName.Users).where({ id: userId }).first();

    test("should not let org A adopt a placeholder that only belongs to org B", async () => {
      // Setup
      const orgA = await h.factories.organization();
      const orgB = await h.factories.organization();
      const identifier = `ph-${randomUUID()}@tenant.example`;
      const placeholder = await placeholderFor(identifier, orgB.id);

      // Action
      const resolved = await signInAs(orgA.id, identifier, `real-${randomUUID()}@tenant.example`);

      // Assert
      expect(resolved).toMatchObject({ isNewUser: true, audits: [] });
      expect(await rowOf(placeholder.id)).toMatchObject({ username: identifier });
    });

    test("should never adopt a placeholder with no membership anywhere", async () => {
      // Setup
      const org = await h.factories.organization();
      const identifier = `ph-${randomUUID()}@tenant.example`;
      const placeholder = await placeholderFor(identifier);

      // Action
      const resolved = await signInAs(org.id, identifier, `real-${randomUUID()}@tenant.example`);

      // Assert
      expect(resolved).toMatchObject({ isNewUser: true, audits: [] });
      expect(await rowOf(placeholder.id)).toMatchObject({ username: identifier });
    });

    test("should let the org that provisioned the placeholder adopt it", async () => {
      // Setup
      const org = await h.factories.organization();
      const identifier = `ph-${randomUUID()}@tenant.example`;
      const asserted = `real-${randomUUID()}@tenant.example`;
      const placeholder = await placeholderFor(identifier, org.id);

      // Action
      const resolved = await signInAs(org.id, identifier, asserted);

      // Assert
      expect(resolved.user.id).toBe(placeholder.id);
      // The audit is what tells a real rewrite happened.
      expect(resolved.audits.map(({ event }) => event)).toEqual([
        {
          type: EventType.OIDC_PROVISIONED_PLACEHOLDER_ADOPTED,
          metadata: {
            userId: placeholder.id,
            externalId: identifier,
            previousUsername: identifier,
            newUsername: asserted
          }
        }
      ]);
      expect(await rowOf(placeholder.id)).toMatchObject({ username: asserted, email: asserted });
    });

    // `sub` is case-sensitive per OIDC Core, so this is a second subject the IdP could hand to a different human.
    // Folding it onto the placeholder would give that human whatever the first subject was provisioned for.
    test("should not let a subject differing only by case adopt another subject's placeholder", async () => {
      // Setup
      const org = await h.factories.organization();
      const identifier = `ph-${randomUUID()}@tenant.example`;
      const placeholder = await placeholderFor(identifier, org.id);

      // Action
      const resolved = await signInAs(org.id, identifier.toUpperCase(), `other-${randomUUID()}@tenant.example`);

      // Assert
      expect(resolved).toMatchObject({ isNewUser: true, audits: [] });
      expect(await rowOf(placeholder.id)).toMatchObject({ username: identifier, email: identifier });
    });

    test("should keep the placeholder adoptable by the subject it was provisioned for", async () => {
      // Setup
      const org = await h.factories.organization();
      const identifier = `ph-${randomUUID()}@tenant.example`;
      const asserted = `real-${randomUUID()}@tenant.example`;
      const placeholder = await placeholderFor(identifier, org.id);
      await signInAs(org.id, identifier.toUpperCase(), `other-${randomUUID()}@tenant.example`);

      // Action
      const resolved = await signInAs(org.id, identifier, asserted);

      // Assert
      expect(resolved.user.id).toBe(placeholder.id);
      expect(resolved.audits).toHaveLength(1);
    });
  });
});
