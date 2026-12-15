import { randomUUID } from "node:crypto";

import { describe, expect, test } from "vitest";

import { ProjectType } from "@app/db/schemas";

import { ProjectTemplateDefinition } from "../models/project-template-definition";
import { ProjectTemplateLink } from "../models/project-template-link";
import { ProjectTemplateV2 } from "../models/project-template-v2";
import { TProjectTemplateLinkStore, TProjectTemplateV2Store } from "../services/dependencies";

export type TProjectTemplateV2StoreFixture = {
  store: TProjectTemplateV2Store;
  linkStore: TProjectTemplateLinkStore;
  newOrg: () => Promise<string>;
  newProject: (orgId: string) => Promise<string>;
};

export const sampleTemplate = (orgId: string, name = "standard", type = ProjectType.SecretManager) =>
  ProjectTemplateV2.create({
    orgId,
    name,
    type,
    definition: ProjectTemplateDefinition.fromDraft({
      environments: {
        allowProjectItems: false,
        items:
          type === ProjectType.SecretManager
            ? [
                { name: "Development", slug: "dev", position: 1 },
                { name: "Production", slug: "prod", position: 2 }
              ]
            : []
      },
      roles: {
        allowProjectItems: true,
        items: [{ name: "Reader", slug: "reader", permissions: [{ subject: "secrets", action: ["read"] }] }]
      },
      users: { allowProjectItems: true, items: [{ userId: randomUUID(), roles: ["reader"] }] },
      groups: { allowProjectItems: true, items: [] },
      identities: {
        allowProjectItems: true,
        items: [{ identityId: null, identityName: "deploy-bot", roles: ["admin"] }]
      }
    })
  });

export const projectTemplateV2StoreContract = (
  name: string,
  makeFixture: () => Promise<TProjectTemplateV2StoreFixture>
) => {
  describe(`${name} (TProjectTemplateV2Store contract)`, () => {
    test("should store a template and read it back by id, by name and by org, definition intact", async () => {
      // Setup
      const { store, newOrg } = await makeFixture();
      const orgId = await newOrg();
      const otherOrgId = await newOrg();
      const created = sampleTemplate(orgId);

      // Action
      await store.insert(created);

      // Assert
      const found = await store.findById(created.id);
      expect(found?.toJSON()).toEqual(created.toJSON());
      expect((await store.findByName({ orgId, name: "standard" }))?.id).toBe(created.id);
      expect(await store.findByName({ orgId: otherOrgId, name: "standard" })).toBeNull();
    });

    test("should page an org's templates by name, filtered by type, with the total", async () => {
      // Setup
      const { store, newOrg } = await makeFixture();
      const orgId = await newOrg();
      await store.insert(sampleTemplate(orgId, "charlie"));
      await store.insert(sampleTemplate(orgId, "alpha"));
      await store.insert(sampleTemplate(orgId, "bravo"));
      await store.insert(sampleTemplate(orgId, "keys", ProjectType.KMS));
      await store.insert(sampleTemplate(await newOrg(), "other-org"));

      // Action
      const page = await store.listByOrg({ orgId, type: ProjectType.SecretManager, offset: 1, limit: 1 });

      // Assert
      expect(page.templates.map((template) => template.name)).toEqual(["bravo"]);
      expect(page.totalCount).toBe(3);
    });

    test("should save only while the stored revision is the one the change started from", async () => {
      // Setup
      const { store, newOrg } = await makeFixture();
      const orgId = await newOrg();
      const stored = await store.insert(sampleTemplate(orgId));
      const first = (await store.findById(stored.id))!;
      const second = (await store.findById(stored.id))!;
      first.replaceContent({ name: "first", description: null, definition: first.definition }, 1);
      second.replaceContent({ name: "second", description: null, definition: second.definition }, 1);

      // Action
      const saved = await store.saveIfUnchangedSince(first, 1);
      const stale = await store.saveIfUnchangedSince(second, 1);

      // Assert
      expect(saved?.revision).toBe(2);
      expect(stale).toBeNull();
      expect((await store.findById(stored.id))?.name).toBe("first");
    });

    test("should delete a template with its project links and return it", async () => {
      // Setup
      const { store, linkStore, newOrg, newProject } = await makeFixture();
      const orgId = await newOrg();
      const stored = await store.insert(sampleTemplate(orgId));
      await linkStore.insert(ProjectTemplateLink.create({ projectId: await newProject(orgId), templateId: stored.id }));

      // Action
      const deleted = await store.deleteById(stored.id);

      // Assert
      expect(deleted?.id).toBe(stored.id);
      expect(await store.findById(stored.id)).toBeNull();
      expect((await linkStore.listByTemplate({ templateId: stored.id, offset: 0, limit: 10 })).totalCount).toBe(0);
      expect(await store.deleteById(stored.id)).toBeNull();
    });
  });

  describe(`${name} (TProjectTemplateLinkStore contract)`, () => {
    test("should page a template's links oldest first with the total, and count links per template", async () => {
      // Setup
      const { store, linkStore, newOrg, newProject } = await makeFixture();
      const orgId = await newOrg();
      const template = await store.insert(sampleTemplate(orgId));
      const unlinked = await store.insert(sampleTemplate(orgId, "unlinked"));
      const start = Date.now();
      const projectIds = [await newProject(orgId), await newProject(orgId), await newProject(orgId)];
      const linkProject = (index: number) =>
        linkStore.insert(
          ProjectTemplateLink.create(
            { projectId: projectIds[index], templateId: template.id },
            new Date(start + index * 1000)
          )
        );
      await linkProject(2);
      await linkProject(0);
      await linkProject(1);

      // Action
      const page = await linkStore.listByTemplate({ templateId: template.id, offset: 1, limit: 5 });
      const counts = await linkStore.countByTemplates([template.id, unlinked.id]);

      // Assert
      expect(page.links.map((link) => link.projectId)).toEqual(projectIds.slice(1));
      expect(page.totalCount).toBe(3);
      expect([...counts.entries()]).toEqual([[template.id, 3]]);
    });
  });
};
