import { randomUUID } from "node:crypto";

import { poolStoreConnection } from "@app/domains/lib/data-access";
import { setupIntegration } from "@app/domains/lib/testing/integration";

import { Organization } from "../models/organization";
import { describeSubOrgStoreContract } from "../testing/sub-org-store-contract";
import { OrganizationStore } from "./organization-store";
import { SubOrgStore } from "./sub-org-store";

describe("SubOrgStore on Postgres", () => {
  const h = setupIntegration();

  const store = () => new SubOrgStore(poolStoreConnection(h.db, () => h.db));
  // Sub-orgs are written by OrganizationStore.
  const writer = () => new OrganizationStore(poolStoreConnection(h.db, () => h.db));

  describeSubOrgStoreContract("Postgres", async () => ({
    subOrgStore: store(),
    organizationStore: writer(),
    newRootOrg: async () => (await h.factories.organization()).id
  }));

  test("should find a sub-org only under its own root and by its parent's slug after OrganizationStore renames it", async () => {
    // Setup
    const root = await h.factories.organization();
    const other = await h.factories.organization();
    const team = await writer().insert(
      Organization.createSubOrganization({
        id: randomUUID(),
        name: "Team",
        slug: "team",
        rootOrgId: root.id,
        parentOrgId: root.id
      })
    );

    // Action
    const renamed = await writer().renameSubOrganization(team.id, { name: "Squad", slug: "squad" });

    // Assert
    expect(await store().findInRoot({ rootOrgId: other.id, id: team.id })).toBeNull();
    expect((await store().findByParentAndSlug({ parentOrgId: root.id, slug: "squad" }))?.id).toBe(team.id);
    expect(renamed).toMatchObject({ name: "Squad", slug: "squad" });
  });
});
