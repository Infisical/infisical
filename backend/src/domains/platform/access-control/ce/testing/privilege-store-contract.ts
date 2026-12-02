import { AccessScope } from "@app/db/schemas";
import { Actor } from "@app/domains/lib/actor-context";

import { Privilege } from "../models/privilege";
import { TPrivilegeStore } from "../services/dependencies";

export type TPrivilegeStoreFixture = {
  store: TPrivilegeStore;
  // A project (in a new org unless one is given), and a user and an identity that can hold privileges in it.
  newProject: (input?: {
    orgId?: string;
    deleteAfter?: Date;
  }) => Promise<{ orgId: string; projectId: string; userId: string; identityId: string }>;
  newUser: () => Promise<string>;
  // A folder grant the actor holds in the project, written the way the folder-permission service writes one.
  addFolderGrant: (input: { projectId: string; actor: Actor; name: string }) => Promise<string>;
};

const readSecrets = [{ subject: "secrets", action: ["read"] }];

// What every TPrivilegeStore must do, run on the in-memory store and on Postgres.
export const privilegeStoreContract = (name: string, makeFixture: () => Promise<TPrivilegeStoreFixture>) => {
  describe(`${name} (privilege store contract)`, () => {
    test("should store the rules packed and hand them back unpacked", async () => {
      // Setup
      const { store, newProject } = await makeFixture();
      const { projectId, userId } = await newProject();
      const privilege = Privilege.create({
        projectId,
        actor: Actor.user(userId),
        name: "reader",
        rules: readSecrets,
        isTemporary: false
      });

      // Action
      const stored = await store.insert(privilege);

      // Assert
      expect(stored.id).toBe(privilege.id);
      expect(stored.unpackedRules()).toEqual([expect.objectContaining(readSecrets[0])]);
      expect((await store.findById(privilege.id))?.unpackedRules()).toEqual(stored.unpackedRules());
    });

    test("should find an actor's privilege by id or name only in its own project and only for that actor", async () => {
      // Setup
      const { store, newProject } = await makeFixture();
      const { projectId, userId, identityId } = await newProject();
      const other = await newProject();
      const user = Actor.user(userId);
      const stored = await store.insert(
        Privilege.create({ projectId, actor: user, name: "mine", rules: readSecrets, isTemporary: false })
      );

      // Action
      const byId = await store.findForActor({ projectId, actor: user, id: stored.id });
      const byName = await store.findForActor({ projectId, actor: user, name: "mine" });
      const otherActor = await store.findForActor({ projectId, actor: Actor.identity(identityId), id: stored.id });
      const otherProject = await store.findForActor({ projectId: other.projectId, actor: user, name: "mine" });

      // Assert
      expect(byId?.id).toBe(stored.id);
      expect(byName?.id).toBe(stored.id);
      expect(otherActor).toBeNull();
      expect(otherProject).toBeNull();
    });

    test("should leave folder grants out of an actor's privileges unless asked for them", async () => {
      // Setup
      const { store, newProject, addFolderGrant } = await makeFixture();
      const { projectId, identityId } = await newProject();
      const identity = Actor.identity(identityId);
      const folderGrantId = await addFolderGrant({ projectId, actor: identity, name: "folder" });
      const own = await store.insert(
        Privilege.create({ projectId, actor: identity, name: "own", rules: readSecrets, isTemporary: false })
      );

      // Action
      const listed = await store.listForActor({ projectId, actor: identity });
      const hidden = await store.findForActor({ projectId, actor: identity, id: folderGrantId });
      const named = await store.findForActor({ projectId, actor: identity, name: "folder", includeFolderGrants: true });

      // Assert
      expect(listed.map((privilege) => privilege.id)).toEqual([own.id]);
      expect(hidden).toBeNull();
      expect(named?.id).toBe(folderGrantId);
      expect((await store.findById(folderGrantId))?.folderId).not.toBeNull();
    });

    test("should find a privilege by name in the project whoever holds it", async () => {
      // Setup
      const { store, newProject } = await makeFixture();
      const { projectId, identityId } = await newProject();
      const stored = await store.insert(
        Privilege.create({
          projectId,
          actor: Actor.identity(identityId),
          name: "named",
          rules: readSecrets,
          isTemporary: false
        })
      );

      // Action
      const found = await store.findByNameInProject({ projectId, name: "named" });
      const missing = await store.findByNameInProject({ projectId, name: "absent" });

      // Assert
      expect(found?.id).toBe(stored.id);
      expect(found?.actor?.equals(Actor.identity(identityId))).toBe(true);
      expect(missing).toBeNull();
    });

    test("should save a change to temporary access with the end time the range sets", async () => {
      // Setup
      const { store, newProject } = await makeFixture();
      const { projectId, userId } = await newProject();
      const stored = await store.insert(
        Privilege.create({ projectId, actor: Actor.user(userId), name: "p", rules: readSecrets, isTemporary: false })
      );
      const startsAt = new Date("2030-01-01T00:00:00.000Z");

      // Action
      const saved = await store.save(
        stored.change({ name: "renamed", isTemporary: true, temporaryRange: "1h", temporaryAccessStartTime: startsAt })
      );

      // Assert
      expect(saved.name).toBe("renamed");
      expect(saved.isTemporary).toBe(true);
      expect(saved.temporaryAccessEndTime?.toISOString()).toBe("2030-01-01T01:00:00.000Z");
      expect((await store.findById(stored.id))?.name).toBe("renamed");
    });

    test("should delete a privilege once and report nothing the second time", async () => {
      // Setup
      const { store, newProject } = await makeFixture();
      const { projectId, userId } = await newProject();
      const stored = await store.insert(
        Privilege.create({ projectId, actor: Actor.user(userId), name: "p", rules: readSecrets, isTemporary: false })
      );

      // Action
      const deleted = await store.deleteById(stored.id);
      const again = await store.deleteById(stored.id);

      // Assert
      expect(deleted?.id).toBe(stored.id);
      expect(again).toBeNull();
      expect(await store.findById(stored.id)).toBeNull();
    });

    test("should list privileges with no approval behind them as not linked", async () => {
      // Setup
      const { store, newProject } = await makeFixture();
      const { projectId, userId } = await newProject();
      const user = Actor.user(userId);
      const stored = await store.insert(
        Privilege.create({ projectId, actor: user, name: "p", rules: readSecrets, isTemporary: false })
      );

      // Action
      const listed = await store.listForActorWithApprovalStatus({ projectId, actor: user });

      // Assert
      expect(listed.map(({ privilege }) => privilege.id)).toEqual([stored.id]);
      expect(listed[0].approval).toEqual({
        isLinkedToAccessApproval: false,
        accessApprovalRequestId: null,
        policyApproverUserIds: []
      });
      expect(await store.isLinkedToAccessApproval(stored.id)).toBe(false);
    });
    test("should delete the actor's privileges in the project and nowhere else", async () => {
      // Setup
      const { store, newProject, newUser } = await makeFixture();
      const { orgId, projectId, userId } = await newProject();
      const { projectId: otherProjectId } = await newProject({ orgId });
      const grant = (holder: string, inProject: string, privilegeName: string) =>
        store.insert(
          Privilege.create({
            projectId: inProject,
            actor: Actor.user(holder),
            name: privilegeName,
            rules: readSecrets,
            isTemporary: false
          })
        );
      await grant(userId, projectId, "here");
      await grant(userId, otherProjectId, "elsewhere");
      await grant(await newUser(), projectId, "someone-else");

      // Action
      const deleted = await store.deleteForActorInScope({
        scope: { scope: AccessScope.Project, orgId, projectId },
        actor: Actor.user(userId)
      });

      // Assert
      expect(deleted).toBe(1);
    });

    test("should delete the actors' privileges in every project of the orgs, pending deletion included", async () => {
      // Setup
      const { store, newProject, newUser } = await makeFixture();
      const { orgId, projectId } = await newProject();
      const { projectId: pending } = await newProject({ orgId, deleteAfter: new Date(Date.now() + 86_400_000) });
      const { projectId: otherOrgProject } = await newProject();
      const [leaver, stayer] = [await newUser(), await newUser()];
      const grant = (holder: string, inProject: string, privilegeName: string) =>
        store.insert(
          Privilege.create({
            projectId: inProject,
            actor: Actor.user(holder),
            name: privilegeName,
            rules: readSecrets,
            isTemporary: false
          })
        );
      await grant(leaver, projectId, "live");
      await grant(leaver, pending, "pending");
      await grant(leaver, otherOrgProject, "other-org");
      await grant(stayer, projectId, "stayer");

      // Action
      const deleted = await store.deleteForActorsInOrgs({ orgIds: [orgId], userIds: [leaver], identityIds: [] });

      // Assert
      expect(deleted).toBe(2);
    });
  });
};
