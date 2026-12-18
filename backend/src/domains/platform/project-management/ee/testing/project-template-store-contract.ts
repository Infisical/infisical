import { randomUUID } from "node:crypto";

import { describe, expect, test } from "vitest";

import { ProjectType } from "@app/db/schemas";

import { ProjectTemplate } from "../models/project-template";
import { TProjectTemplateStore } from "../services/dependencies";

export type TProjectTemplateStoreFixture = {
  store: TProjectTemplateStore;
  newOrg: () => Promise<string>;
  // Each returns the id a template member row references.
  addOrgUser: (orgId: string, username: string) => Promise<string>;
  addOrgGroup: (orgId: string, slug: string) => Promise<string>;
  addOrgIdentity: (orgId: string, name: string) => Promise<string>;
};

// Usernames are unique across the instance, so each test names its own users.
const uniqueName = (name: string) => `${randomUUID().slice(0, 8)}-${name}`;

export const projectTemplateStoreContract = (
  name: string,
  makeFixture: () => Promise<TProjectTemplateStoreFixture>
) => {
  describe(`${name} (TProjectTemplateStore contract)`, () => {
    const template = (orgId: string, templateName = "standard", type = ProjectType.SecretManager) =>
      ProjectTemplate.create({
        orgId,
        name: templateName,
        type,
        roles: [{ name: "Reader", slug: "reader", permissions: [{ subject: "secrets", action: ["read"] }] }],
        projectManagedIdentities: [{ name: "deploy-bot", roles: ["reader"] }]
      });

    test("should store a template and read it back by id, by name and by org, JSON columns intact", async () => {
      // Setup
      const { store, newOrg } = await makeFixture();
      const orgId = await newOrg();
      const otherOrgId = await newOrg();
      const created = template(orgId);

      // Action
      const stored = await store.insert(created);

      // Assert
      expect(stored.id).toBe(created.id);
      const found = await store.findById(created.id);
      expect(found?.packedRoles.map((role) => role.slug)).toEqual(["reader"]);
      expect(found?.projectManagedIdentities).toEqual([{ name: "deploy-bot", roles: ["reader"] }]);
      expect(found?.toJSON().environments).toEqual([
        { name: "Development", slug: "dev", position: 1 },
        { name: "Staging", slug: "staging", position: 2 },
        { name: "Production", slug: "prod", position: 3 }
      ]);
      expect((await store.findByName({ orgId, name: "standard" }))?.id).toBe(created.id);
      expect(await store.findByName({ orgId: otherOrgId, name: "standard" })).toBeNull();
      expect(await store.isNameTaken({ orgId, name: "standard" })).toBe(true);
      expect(await store.isNameTaken({ orgId: otherOrgId, name: "standard" })).toBe(false);
      expect((await store.listByOrg({ orgId })).map((t) => t.id)).toEqual([created.id]);
      expect(await store.listByOrg({ orgId, type: ProjectType.KMS })).toEqual([]);
    });

    test("should keep a non-Secrets Management template's environments empty", async () => {
      // Setup
      const { store, newOrg } = await makeFixture();
      const orgId = await newOrg();

      // Action
      const stored = await store.insert(template(orgId, "kms", ProjectType.KMS));

      // Assert
      expect((await store.findById(stored.id))?.toJSON().environments ?? null).toBeNull();
    });

    test("should replace each member kind given, keep the ones left out, and name the members", async () => {
      // Setup
      const { store, newOrg, addOrgUser, addOrgGroup, addOrgIdentity } = await makeFixture();
      const orgId = await newOrg();
      const stored = await store.insert(template(orgId));
      const ada = uniqueName("ada@example.com");
      const membershipId = await addOrgUser(orgId, ada);
      const groupId = await addOrgGroup(orgId, "devs");
      const identityId = await addOrgIdentity(orgId, "ci-bot");
      await store.replaceMembers(stored.id, {
        users: [{ membershipId, roles: ["reader"] }],
        groups: [{ groupId, roles: ["viewer"] }],
        identities: [{ identityId, roles: ["member"] }]
      });

      // Action
      await store.replaceMembers(stored.id, { groups: [] });

      // Assert
      const members = await store.findMembers(stored.id);
      expect(members.users).toEqual([{ membershipId, username: ada, roles: ["reader"] }]);
      expect(members.groups).toEqual([]);
      expect(members.identities).toEqual([{ identityId, identityName: "ci-bot", roles: ["member"] }]);
    });

    test("should save changed columns", async () => {
      // Setup
      const { store, newOrg } = await makeFixture();
      const orgId = await newOrg();
      const stored = await store.insert(template(orgId));

      // Action
      stored.change({ name: "renamed", projectManagedIdentities: null });
      await store.save(stored);

      // Assert
      const found = await store.findById(stored.id);
      expect(found?.name).toBe("renamed");
      expect(found?.projectManagedIdentities).toEqual([]);
    });

    test("should delete a template with its members and return it", async () => {
      // Setup
      const { store, newOrg, addOrgUser } = await makeFixture();
      const orgId = await newOrg();
      const stored = await store.insert(template(orgId));
      const membershipId = await addOrgUser(orgId, uniqueName("ada@example.com"));
      await store.replaceMembers(stored.id, { users: [{ membershipId, roles: ["reader"] }] });

      // Action
      const deleted = await store.deleteById(stored.id);

      // Assert
      expect(deleted?.id).toBe(stored.id);
      expect(await store.findById(stored.id)).toBeNull();
      expect((await store.findMembers(stored.id)).users).toEqual([]);
      expect(await store.deleteById(stored.id)).toBeNull();
    });

    test("should find only the org's own users, groups and identities, users by username in any case", async () => {
      // Setup
      const { store, newOrg, addOrgUser, addOrgGroup, addOrgIdentity } = await makeFixture();
      const orgId = await newOrg();
      const otherOrgId = await newOrg();
      const ada = uniqueName("ada@example.com");
      const eve = uniqueName("eve@example.com");
      const membershipId = await addOrgUser(orgId, ada);
      await addOrgUser(otherOrgId, eve);
      const groupId = await addOrgGroup(orgId, "devs");
      await addOrgGroup(otherOrgId, "ops");
      const identityId = await addOrgIdentity(orgId, "ci-bot");
      const otherIdentityId = await addOrgIdentity(otherOrgId, "ci-bot");

      // Action
      const users = await store.findOrgUserMemberships({ orgId, usernames: [ada.toUpperCase(), eve] });
      const groups = await store.findOrgGroups({ orgId, slugs: ["devs", "ops"] });
      const identities = await store.findOrgIdentities({ orgId, identityIds: [identityId, otherIdentityId] });

      // Assert
      expect(users).toEqual([{ membershipId, username: ada }]);
      expect(groups).toEqual([{ id: groupId, slug: "devs" }]);
      expect(identities).toEqual([{ id: identityId }]);
    });
  });
};
