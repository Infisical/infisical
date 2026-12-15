import { TableName } from "@app/db/schemas";
import { poolStoreConnection } from "@app/domains/lib/data-access";
import { setupIntegration } from "@app/domains/lib/testing/integration";

import { projectTemplateMemberLookupStoreContract } from "../testing/project-template-member-lookup-store-contract";
import { ProjectTemplateMemberLookupStore } from "./project-template-member-lookup-store";

describe("ProjectTemplateMemberLookupStore on Postgres", () => {
  const h = setupIntegration();

  projectTemplateMemberLookupStoreContract("ProjectTemplateMemberLookupStore", async () => ({
    store: new ProjectTemplateMemberLookupStore(poolStoreConnection(h.db, () => h.db)),
    newOrg: async () => (await h.factories.organization()).id,
    addOrgUser: async (orgId, username) => {
      const user = await h.factories.user({ username, email: username });
      await h.factories.orgMembership({ orgId, userId: user.id });
      return user.id;
    },
    addOrgGroup: async (orgId, slug) => {
      const [group] = await h.db(TableName.Groups).insert({ orgId, slug, name: slug }).returning("id");
      return group.id as string;
    },
    addOrgIdentity: async (orgId, name) => {
      const [identity] = await h.db(TableName.Identity).insert({ orgId, name }).returning("id");
      return identity.id as string;
    }
  }));
});
