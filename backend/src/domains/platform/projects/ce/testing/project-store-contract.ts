import { randomUUID } from "node:crypto";

import { ProjectType } from "@app/db/schemas";
import { Actor } from "@app/domains/lib/actor-context";
import { RuleViolationError } from "@app/domains/lib/errors";

import { Project } from "../models/project";
import { TProjectStore } from "../services/dependencies";

export type TProjectStoreFixture = {
  store: TProjectStore;
  newOrg: () => Promise<string>;
};

export const describeProjectStoreContract = (name: string, setup: () => Promise<TProjectStoreFixture>) => {
  describe(`ProjectStore contract (${name})`, () => {
    test("should insert a project, find it by id and slug, and refuse a duplicate slug in the same org", async () => {
      // Setup
      const { store, newOrg } = await setup();
      const orgId = await newOrg();
      const created = Project.create({ orgId, name: "Payments", slug: "payments", type: ProjectType.SecretManager });

      // Action
      const stored = await store.insert(created);
      const byId = await store.findById(stored.id);
      const bySlug = await store.findBySlug(orgId, "payments");
      const duplicate = store.insert(
        Project.create({ orgId, name: "Payments 2", slug: "payments", type: ProjectType.SecretManager })
      );

      // Assert
      expect(byId?.id).toBe(stored.id);
      expect(bySlug?.id).toBe(stored.id);
      await expect(duplicate).rejects.toThrow(RuleViolationError);
    });

    test("should soft-delete, hide from live reads, restore within grace period, and expire", async () => {
      // Setup
      const { store, newOrg } = await setup();
      const orgId = await newOrg();
      const project = await store.insert(
        Project.create({ orgId, name: "Billing", slug: "billing", type: ProjectType.SecretManager })
      );

      // Action
      project.softDelete({
        hardDelete: false,
        gracePeriod: true,
        deletedBy: { type: "user", id: "00000000-0000-0000-0000-000000000001" }
      });
      const deleted = await store.softDelete(project);
      const liveAfterDelete = await store.findById(project.id);
      const includingDeleted = await store.findIncludingDeleted(project.id);

      // Assert
      expect(deleted?.deleteAfter).not.toBeNull();
      expect(liveAfterDelete).toBeNull();
      expect(includingDeleted?.id).toBe(project.id);

      // Action: restore
      const restored = await store.restore(project.id, new Date());
      expect(restored?.deleteAfter).toBeNull();
      expect((await store.findById(project.id))?.id).toBe(project.id);

      // Action: soft delete again and expire
      const toExpire = (await store.findById(project.id))!;
      toExpire.softDelete({
        hardDelete: false,
        gracePeriod: true,
        deletedBy: { type: "user", id: "00000000-0000-0000-0000-000000000001" }
      });
      const softDeletedAgain = (await store.softDelete(toExpire))!;
      softDeletedAgain.expire(new Date());
      const expired = await store.expire(softDeletedAgain);

      // Assert
      expect(expired?.slug).not.toBe("billing");
      expect(await store.restore(project.id, new Date(Date.now() + 1000))).toBeNull();
    });

    test("should list projects by ids and search within the org", async () => {
      // Setup
      const { store, newOrg } = await setup();
      const orgId = await newOrg();
      const alpha = await store.insert(Project.create({ orgId, name: "Alpha", type: ProjectType.SecretManager }));
      const beta = await store.insert(Project.create({ orgId, name: "Beta", type: ProjectType.KMS }));

      // Action
      const listed = await store.listByIds({ projectIds: [beta.id, alpha.id], orgIds: [orgId] });
      const searched = await store.search({
        orgId,
        member: Actor.user(randomUUID()),
        name: "bet",
        sortBy: "name",
        sortDir: "asc",
        limit: 10,
        offset: 0
      });

      // Assert
      expect(listed.map((p) => p.id)).toEqual([alpha.id, beta.id]);
      expect(searched.totalCount).toBe(1);
      expect(searched.projects.map((p) => p.project.id)).toEqual([beta.id]);
    });

    test("should hard-delete a project by id and return null on a second delete", async () => {
      // Setup
      const { store, newOrg } = await setup();
      const orgId = await newOrg();
      const project = await store.insert(Project.create({ orgId, name: "Temp", type: ProjectType.SecretManager }));

      // Action
      const first = await store.deleteById(project.id);
      const second = await store.deleteById(project.id);

      // Assert
      expect(first?.id).toBe(project.id);
      expect(second).toBeNull();
      expect(await store.findIncludingDeleted(project.id)).toBeNull();
    });

    test("should find the org's newest project of a type, one scheduled for deletion included", async () => {
      // Setup
      const { store, newOrg } = await setup();
      const [orgId, otherOrgId] = [await newOrg(), await newOrg()];
      const pam = (slug: string, owner = orgId) =>
        store.insert(Project.create({ orgId: owner, name: slug, slug, type: ProjectType.PAM }));
      await pam("older");
      await new Promise((resolve) => {
        setTimeout(resolve, 5);
      });
      const newest = await pam("newest");
      await store.insert(Project.create({ orgId, name: "Secrets", slug: "secrets", type: ProjectType.SecretManager }));
      await pam("elsewhere", otherOrgId);
      newest.softDelete({
        hardDelete: false,
        gracePeriod: true,
        deletedBy: { type: "user", id: "00000000-0000-0000-0000-000000000001" }
      });
      await store.softDelete(newest);

      // Action
      const found = await store.findNewestIdOfType({ orgId, type: ProjectType.PAM });
      const none = await store.findNewestIdOfType({ orgId, type: ProjectType.KMS });

      // Assert
      expect(found).toBe(newest.id);
      expect(none).toBeNull();
    });

    test("should find the org's newest live project of a type, skipping one scheduled for deletion", async () => {
      // Setup
      const { store, newOrg } = await setup();
      const orgId = await newOrg();
      const now = Date.now();
      const pam = (slug: string, createdAt: number) =>
        store.insert(Project.create({ orgId, name: slug, slug, type: ProjectType.PAM }, new Date(createdAt)));
      await pam("older-live", now - 2000);
      const live = await pam("live", now - 1000);
      const deleting = await pam("deleting", now);
      deleting.softDelete({
        hardDelete: false,
        gracePeriod: true,
        deletedBy: { type: "user", id: "00000000-0000-0000-0000-000000000001" }
      });
      await store.softDelete(deleting);

      // Action
      const found = await store.findNewestLiveIdOfType({ orgId, type: ProjectType.PAM });
      const none = await store.findNewestLiveIdOfType({ orgId, type: ProjectType.KMS });

      // Assert
      expect(found).toBe(live.id);
      expect(none).toBeNull();
    });

    test("should find the labels of projects in any org, deleted projects included, skipping unknown ids", async () => {
      // Setup
      const { store, newOrg } = await setup();
      const [orgId, otherOrgId] = [await newOrg(), await newOrg()];
      const live = await store.insert(
        Project.create({ orgId, name: "Live", slug: `live-${randomUUID()}`, type: ProjectType.SecretManager })
      );
      const elsewhere = await store.insert(
        Project.create({
          orgId: otherOrgId,
          name: "Elsewhere",
          slug: `elsewhere-${randomUUID()}`,
          type: ProjectType.PAM
        })
      );
      const deleting = await store.insert(
        Project.create({ orgId, name: "Going", slug: `going-${randomUUID()}`, type: ProjectType.KMS })
      );
      deleting.softDelete({
        hardDelete: false,
        gracePeriod: true,
        deletedBy: { type: "user", id: "00000000-0000-0000-0000-000000000001" }
      });
      await store.softDelete(deleting);

      // Action
      const labels = await store.findLabelsIncludingDeleted([live.id, elsewhere.id, deleting.id, randomUUID()]);
      const none = await store.findLabelsIncludingDeleted([]);

      // Assert
      expect(labels.sort((a, b) => a.name.localeCompare(b.name))).toEqual([
        { id: elsewhere.id, name: "Elsewhere", type: ProjectType.PAM, orgId: otherOrgId },
        { id: deleting.id, name: "Going", type: ProjectType.KMS, orgId },
        { id: live.id, name: "Live", type: ProjectType.SecretManager, orgId }
      ]);
      expect(none).toEqual([]);
    });

    test("should find the names of live projects in any org, skipping deleted projects and unknown ids", async () => {
      // Setup
      const { store, newOrg } = await setup();
      const [orgId, otherOrgId] = [await newOrg(), await newOrg()];
      const live = await store.insert(
        Project.create({ orgId, name: "Live", slug: `live-${randomUUID()}`, type: ProjectType.SecretManager })
      );
      const otherOrgLive = await store.insert(
        Project.create({
          orgId: otherOrgId,
          name: "Elsewhere",
          slug: `elsewhere-${randomUUID()}`,
          type: ProjectType.SecretManager
        })
      );
      const deleting = await store.insert(
        Project.create({ orgId, name: "Going", slug: `going-${randomUUID()}`, type: ProjectType.SecretManager })
      );
      deleting.softDelete({
        hardDelete: false,
        gracePeriod: true,
        deletedBy: { type: "user", id: "00000000-0000-0000-0000-000000000001" }
      });
      await store.softDelete(deleting);

      // Action
      const names = await store.findProjectNames([live.id, otherOrgLive.id, deleting.id, randomUUID()]);
      const none = await store.findProjectNames([]);

      // Assert
      expect(names.map(({ id }) => id).sort()).toEqual([live.id, otherOrgLive.id].sort());
      expect(none).toEqual([]);
    });
  });
};
