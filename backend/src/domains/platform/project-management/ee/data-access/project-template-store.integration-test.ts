import { ProjectType, TableName } from "@app/db/schemas";
import { poolStoreConnection, singleStoreConnection } from "@app/domains/lib/data-access";
import { setupIntegration } from "@app/domains/lib/testing/integration";
import { TransactionRunner } from "@app/domains/lib/transactions";

import { ProjectTemplate } from "../models/project-template";
import { TProjectManagementEeStores } from "../services/dependencies";
import { projectTemplateStoreContract } from "../testing/project-template-store-contract";
import { ProjectTemplateStore } from "./project-template-store";

describe("ProjectTemplateStore on Postgres", () => {
  const h = setupIntegration();

  projectTemplateStoreContract("ProjectTemplateStore", async () => ({
    store: new ProjectTemplateStore(poolStoreConnection(h.db, () => h.db)),
    newOrg: async () => (await h.factories.organization()).id,
    addOrgUser: async (orgId, username) => {
      const user = await h.factories.user({ username, email: username });
      return (await h.factories.orgMembership({ orgId, userId: user.id })).id;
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

  test("should count one type of template across a root org and its sub-orgs only", async () => {
    // Setup
    const root = await h.factories.organization();
    const sub = await h.factories.organization({ rootOrgId: root.id, parentOrgId: root.id });
    const other = await h.factories.organization();
    const store = new ProjectTemplateStore(poolStoreConnection(h.db, () => h.db));
    const add = (orgId: string, name: string, type: ProjectType) =>
      store.insert(ProjectTemplate.create({ orgId, name, type, roles: [] }));
    await add(root.id, "root-a", ProjectType.SecretManager);
    await add(sub.id, "sub-a", ProjectType.SecretManager);
    await add(sub.id, "sub-kms", ProjectType.KMS);
    await add(other.id, "other-a", ProjectType.SecretManager);

    // Action
    const count = await store.countByTypeInOrgTree({ rootOrgId: root.id, type: ProjectType.SecretManager });

    // Assert
    expect(count).toBe(2);
  });

  test("should count project templates v2 with Secrets Management templates only", async () => {
    // Setup
    const root = await h.factories.organization();
    const sub = await h.factories.organization({ rootOrgId: root.id, parentOrgId: root.id });
    const store = new ProjectTemplateStore(poolStoreConnection(h.db, () => h.db));
    await store.insert(
      ProjectTemplate.create({ orgId: root.id, name: "legacy", type: ProjectType.SecretManager, roles: [] })
    );
    await h.db(TableName.ProjectTemplateV2).insert({ orgId: sub.id, name: "linked", definition: JSON.stringify({}) });

    // Action
    const secretManager = await store.countByTypeInOrgTree({ rootOrgId: root.id, type: ProjectType.SecretManager });
    const kms = await store.countByTypeInOrgTree({ rootOrgId: root.id, type: ProjectType.KMS });

    // Assert
    expect(secretManager).toBe(2);
    expect(kms).toBe(0);
  });

  test("should leave no template and no members when the transaction rolls back", async () => {
    // Setup
    const org = await h.factories.organization();
    const user = await h.factories.user();
    const membership = await h.factories.orgMembership({ orgId: org.id, userId: user.id });
    const template = ProjectTemplate.create({
      orgId: org.id,
      name: "rolled-back",
      type: ProjectType.SecretManager,
      roles: []
    });
    const runner = new TransactionRunner<TProjectManagementEeStores>(h.db, (trx, locks) => ({
      projectTemplateStore: new ProjectTemplateStore(singleStoreConnection(trx)),
      locks
    }));

    // Action
    const result = runner.run(async ({ stores }) => {
      await stores.projectTemplateStore.insert(template);
      await stores.projectTemplateStore.replaceMembers(template.id, {
        users: [{ membershipId: membership.id, roles: ["admin"] }]
      });
      throw new Error("abort");
    });

    // Assert
    await expect(result).rejects.toThrow("abort");
    expect(await h.db(TableName.ProjectTemplates).where({ id: template.id }).first()).toBeUndefined();
    expect(await h.db(TableName.ProjectTemplateUserMembership).where({ projectTemplateId: template.id })).toEqual([]);
  });
});
