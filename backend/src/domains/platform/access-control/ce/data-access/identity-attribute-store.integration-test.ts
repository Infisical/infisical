import { TableName } from "@app/db/schemas";
import { Actor } from "@app/domains/lib/actor-context";
import { poolStoreConnection } from "@app/domains/lib/data-access";
import { randomId, setupIntegration } from "@app/domains/lib/testing/integration";

import { IdentityAttributeStore } from "./identity-attribute-store";

describe("IdentityAttributeStore.replace", () => {
  const h = setupIntegration();

  const newIdentity = async () => {
    const org = await h.factories.organization();
    const [identity] = await h
      .db(TableName.Identity)
      .insert({ name: `identity-${randomId()}`, orgId: org.id })
      .returning("id");
    return { orgId: org.id, actor: Actor.identity(identity.id as string) };
  };

  test("should return the rows it inserted with their ids and drop the old ones", async () => {
    // Setup
    const store = new IdentityAttributeStore(poolStoreConnection(h.db, () => h.db));
    const { orgId, actor } = await newIdentity();
    await store.replace({ orgId, actor, attributes: [{ key: "old", value: "1" }] });

    // Action
    const inserted = await store.replace({ orgId, actor, attributes: [{ key: "env", value: "prod" }] });

    // Assert
    const rows = await h.db(TableName.IdentityMetadata).where({ identityId: actor.id }).select("id", "key", "value");
    expect(inserted).toEqual(rows);
    expect(inserted.map(({ key, value }) => ({ key, value }))).toEqual([{ key: "env", value: "prod" }]);
    expect(typeof inserted[0].id).toBe("string");
  });

  test("should return nothing when the attributes are cleared", async () => {
    // Setup
    const store = new IdentityAttributeStore(poolStoreConnection(h.db, () => h.db));
    const { orgId, actor } = await newIdentity();
    await store.replace({ orgId, actor, attributes: [{ key: "old", value: "1" }] });

    // Action
    const inserted = await store.replace({ orgId, actor, attributes: [] });

    // Assert
    expect(inserted).toEqual([]);
    expect(await h.db(TableName.IdentityMetadata).where({ identityId: actor.id })).toHaveLength(0);
  });
});
