import { TableName } from "@app/db/schemas";
import { singleStoreConnection } from "@app/domains/lib/data-access";
import { setupIntegration } from "@app/domains/lib/testing/integration";
import { sealKnexTransaction, TransactionRunner } from "@app/domains/lib/transactions";

import { AccessTokenStore } from "../../data-access/access-token-store";
import { IdentityStore } from "../../data-access/identity-store";
import { RevocationStore } from "../../data-access/revocation-store";
import { TMachineIdentitiesStores } from "../dependencies";
import { IdentityService } from "./service";

// The project service creates template identities through this inside its own Knex transaction.
describe("IdentityService.within(sealKnexTransaction(trx)).createIdentity", () => {
  const h = setupIntegration();

  const identityService = () =>
    new IdentityService({
      transactionRunner: new TransactionRunner<TMachineIdentitiesStores>(h.db, (trx, locks) => ({
        identityStore: new IdentityStore(singleStoreConnection(trx)),
        accessTokenStore: new AccessTokenStore(singleStoreConnection(trx)),
        revocationStore: new RevocationStore(singleStoreConnection(trx)),
        locks
      }))
    } as never);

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
});
