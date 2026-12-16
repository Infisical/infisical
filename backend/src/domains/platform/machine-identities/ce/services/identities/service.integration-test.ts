import { IdentityAuthMethod, TableName } from "@app/db/schemas";
import { singleStoreConnection } from "@app/domains/lib/data-access";
import { setupIntegration } from "@app/domains/lib/testing/integration";
import { sealKnexTransaction, TransactionRunner } from "@app/domains/lib/transactions";
import { crypto } from "@app/lib/crypto/cryptography";

import { buildStores } from "../../data-access/build-stores";
import { AccessTokenPolicy } from "../../models/access-token-policy";
import { buildAccessTokenService } from "../../testing/build-access-token-service";
import { TMachineIdentitiesStores } from "../dependencies";
import { IdentityService } from "./service";

vi.mock("@app/lib/logger", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }
}));

// The project service creates template identities through this inside its own Knex transaction.
describe("IdentityService.within(sealKnexTransaction(trx)).createIdentity", () => {
  const h = setupIntegration();

  beforeAll(async () => {
    await crypto.initialize(async () => null);
  });

  const identityService = () => {
    const transactionRunner = new TransactionRunner<TMachineIdentitiesStores>(h.db, (trx, locks) => ({
      ...buildStores(singleStoreConnection(trx)),
      locks
    }));
    return new IdentityService({
      transactionRunner,
      accessTokenService: buildAccessTokenService({ ...buildStores(singleStoreConnection(h.db)), transactionRunner })
    } as never);
  };

  test("writes the identity with the caller's transaction", async () => {
    const org = await h.factories.organization();
    const { project } = await h.factories.project({ orgId: org.id });

    const created = await h.db.transaction(async (trx) =>
      identityService()
        .within(sealKnexTransaction(trx))
        .createIdentity({ name: "template-bot", orgId: org.id, projectId: project.id })
    );

    expect(await h.db(TableName.Identity).where({ id: created.id }).first()).toMatchObject({
      name: "template-bot",
      orgId: org.id,
      projectId: project.id
    });
  });

  test("rolls back with the caller's transaction", async () => {
    const org = await h.factories.organization();
    let createdId = "";

    await expect(
      h.db.transaction(async (trx) => {
        createdId = (
          await identityService()
            .within(sealKnexTransaction(trx))
            .createIdentity({ name: "template-bot", orgId: org.id })
        ).id;
        throw new Error("project create failed");
      })
    ).rejects.toThrow("project create failed");

    expect(await h.db(TableName.Identity).where({ id: createdId }).first()).toBeUndefined();
  });

  // The instance bootstrap creates its admin identity and first token in the transaction that claims the instance.
  test("attaches Token Auth and persists the named token with the caller's transaction, or neither", async () => {
    const org = await h.factories.organization();
    const policy = AccessTokenPolicy.create({
      accessTokenTTL: 0,
      accessTokenMaxTTL: 0,
      accessTokenNumUsesLimit: 0,
      accessTokenPeriod: 0,
      accessTokenTrustedIps: []
    });
    const bootstrap = (fail: boolean) =>
      h.db.transaction(async (trx) => {
        const identities = identityService().within(sealKnexTransaction(trx));
        const identity = await identities.createIdentity({ name: "Instance Admin Identity", orgId: org.id });
        const issued = await identities.attachTokenAuth({
          identity,
          policy,
          tokenName: "Instance Admin Token",
          orgId: org.id,
          rootOrgId: org.id,
          parentOrgId: org.id
        });
        if (fail) throw new Error("claim failed");
        return { identity, issued };
      });

    const { identity, issued } = await bootstrap(false);
    await expect(bootstrap(true)).rejects.toThrow("claim failed");

    expect(issued.accessToken).toEqual(expect.any(String));
    expect(await h.db(TableName.IdentityTokenAuth).where({ identityId: identity.id }).first()).toBeDefined();
    expect(await h.db(TableName.IdentityAccessToken).where({ identityId: identity.id })).toEqual([
      expect.objectContaining({
        name: "Instance Admin Token",
        authMethod: IdentityAuthMethod.TOKEN_AUTH,
        subOrganizationId: org.id
      })
    ]);
    expect(await h.db(TableName.Identity).where({ orgId: org.id, name: "Instance Admin Identity" })).toHaveLength(1);
  });
});
