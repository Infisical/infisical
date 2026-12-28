import { TableName } from "@app/db/schemas";
import { poolStoreConnection } from "@app/domains/lib/data-access";
import { setupIntegration } from "@app/domains/lib/testing/integration";
import { randomId } from "@app/domains/lib/testing/integration/run";
import { TransactionRunner } from "@app/domains/lib/transactions";

import { Identity } from "../models/identity";
import { describeAuthMethodStoreContract } from "../testing/auth-method-store-contract";
import { oidcAuthFactory } from "../testing/federated-auth-method-factories";
import { insertAuthTemplate } from "../testing/insert-auth-template";
import { describeTemplateLinkedConfigStoreContract } from "../testing/template-linked-config-store-contract";
import { oidcTemplateLinkedFactory } from "../testing/template-linked-factories";
import { AuthTemplateLockStore } from "./auth-template-lock-store";
import { IdentityStore } from "./identity-store";
import { OidcAuthStore } from "./oidc-auth-store";

vi.mock("@app/lib/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));

describe("OIDC Auth store", () => {
  const h = setupIntegration();
  const connection = () => poolStoreConnection(h.db, () => h.db);

  const newIdentityId = async () => {
    const org = await h.factories.organization();
    const identity = Identity.create({ name: `identity-${randomId()}`, orgId: org.id });
    await new IdentityStore(connection()).insert(identity);
    return identity.id;
  };

  describeAuthMethodStoreContract(
    "OidcAuthStore contract: postgres",
    async () => ({ store: new OidcAuthStore(connection()), newIdentityId }),
    oidcAuthFactory
  );

  describeTemplateLinkedConfigStoreContract(
    "OidcAuthStore template link contract: postgres",
    async () => ({
      store: new OidcAuthStore(connection()),
      newIdentityId,
      newTemplateId: () => insertAuthTemplate(h, "oidc")
    }),
    oidcTemplateLinkedFactory
  );

  describe("AuthTemplateLockStore.findUpdatedAtForShare", () => {
    test("should read the template's updatedAt inside the transaction, null for a missing one", async () => {
      // Setup
      const org = await h.factories.organization();
      const [template] = (await h
        .db(TableName.IdentityAuthTemplate)
        .insert({
          orgId: org.id,
          name: `template-${randomId()}`,
          authMethod: "oidc",
          templateFields: Buffer.from("fields")
        } as never)
        .returning(["id", "updatedAt"])) as { id: string; updatedAt: Date }[];
      const runner = new TransactionRunner(h.db, () => ({}));
      const store = new AuthTemplateLockStore();

      // Action
      const found = await runner.run(({ tx }) =>
        Promise.all([
          store.findUpdatedAtForShare(template.id, tx),
          store.findUpdatedAtForShare("00000000-0000-4000-8000-000000000000", tx)
        ])
      );

      // Assert
      expect(found).toEqual([template.updatedAt, null]);
    });
  });
});
