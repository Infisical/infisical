import { ProjectType, TableName } from "@app/db/schemas";
import { poolStoreConnection } from "@app/domains/lib/data-access";
import { setupIntegration } from "@app/domains/lib/testing/integration";

import { ProjectTemplateLink } from "../models/project-template-link";
import { projectTemplateV2StoreContract, sampleTemplate } from "../testing/project-template-v2-store-contract";
import { ProjectTemplateLinkStore } from "./project-template-link-store";
import { ProjectTemplateV2Store } from "./project-template-v2-store";

describe("ProjectTemplateV2Store and ProjectTemplateLinkStore on Postgres", () => {
  const h = setupIntegration();

  projectTemplateV2StoreContract("ProjectTemplateV2Store", async () => ({
    store: new ProjectTemplateV2Store(poolStoreConnection(h.db, () => h.db)),
    linkStore: new ProjectTemplateLinkStore(poolStoreConnection(h.db, () => h.db)),
    newOrg: async () => (await h.factories.organization()).id,
    newProject: async (orgId) => (await h.factories.project({ orgId })).project.id
  }));

  test("should count one type of template across a root org and its sub-orgs only", async () => {
    // Setup
    const root = await h.factories.organization();
    const sub = await h.factories.organization({ rootOrgId: root.id, parentOrgId: root.id });
    const other = await h.factories.organization();
    const store = new ProjectTemplateV2Store(poolStoreConnection(h.db, () => h.db));
    await store.insert(sampleTemplate(root.id, "root-a"));
    await store.insert(sampleTemplate(sub.id, "sub-a"));
    await store.insert(sampleTemplate(sub.id, "sub-kms", ProjectType.KMS));
    await store.insert(sampleTemplate(other.id, "other-a"));

    // Action
    const count = await store.countByTypeInOrgTree({ rootOrgId: root.id, type: ProjectType.SecretManager });

    // Assert
    expect(count).toBe(2);
  });

  test("should drop a project's link when the project is deleted", async () => {
    // Setup
    const org = await h.factories.organization();
    const { project } = await h.factories.project({ orgId: org.id });
    const store = new ProjectTemplateV2Store(poolStoreConnection(h.db, () => h.db));
    const linkStore = new ProjectTemplateLinkStore(poolStoreConnection(h.db, () => h.db));
    const template = await store.insert(sampleTemplate(org.id));
    await linkStore.insert(ProjectTemplateLink.create({ projectId: project.id, templateId: template.id }));

    // Action
    await h.db(TableName.Project).where({ id: project.id }).delete();

    // Assert
    expect((await linkStore.listByTemplate({ templateId: template.id, offset: 0, limit: 10 })).totalCount).toBe(0);
  });
});
