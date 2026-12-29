import { AccessScope } from "@app/db/schemas";
import { Actor, TPrivilegeHolderKind } from "@app/domains/lib/actor-context";

import { Privilege } from "../models/privilege";
import { TPrivilegeStore } from "../services/dependencies";
import { TGrantSeeder } from "./grant-fixture";

export type TPrivilegeStoreFixture = {
  store: TPrivilegeStore;
  // In a new org unless one is given.
  newProject: (input?: {
    orgId?: string;
    deleteAfter?: Date;
  }) => Promise<{ orgId: string; projectId: string; userId: string; identityId: string }>;
  newUser: () => Promise<string>;
  // Written the way the folder-permission service writes one.
  addFolderGrant: (input: { projectId: string; actor: Actor; name: string }) => Promise<string>;
  // Memberships and groups that decide whether a privilege's holder still reaches its project.
  seed: TGrantSeeder;
  // An active approval grant in the project, for a privilege to point at.
  newGrantId: (projectId: string) => Promise<string>;
};

const readSecrets = [{ subject: "secrets", action: ["read"] }];

// Runs on the in-memory store and on Postgres.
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
      expect(await store.countForActor({ projectId, actor: identity })).toBe(1);
      expect(hidden).toBeNull();
      expect(named?.id).toBe(folderGrantId);
      expect((await store.findById(folderGrantId))?.folderId).not.toBeNull();
    });

    test("should find which of the named users hold an active privilege of their own in the project", async () => {
      // Setup
      const { store, newProject, newUser, addFolderGrant } = await makeFixture();
      const { projectId, userId: permanent } = await newProject();
      const other = await newProject();
      const [running, expired, folderOnly, elsewhere, unasked] = await Promise.all(
        Array.from({ length: 5 }, () => newUser())
      );
      const insert = (userId: string, inProject: string, startsAt?: Date) =>
        store.insert(
          Privilege.create({
            projectId: inProject,
            actor: Actor.user(userId),
            name: `p-${userId}`,
            rules: readSecrets,
            ...(startsAt
              ? { isTemporary: true, temporaryRange: "1h", temporaryAccessStartTime: startsAt }
              : { isTemporary: false })
          })
        );
      await insert(permanent, projectId);
      await insert(running, projectId, new Date());
      await insert(expired, projectId, new Date("2020-01-01T00:00:00.000Z"));
      await addFolderGrant({ projectId, actor: Actor.user(folderOnly), name: "folder" });
      await insert(elsewhere, other.projectId);
      await insert(unasked, projectId);

      // Action
      const holders = await store.findUserIdsWithActivePrivilege({
        projectId,
        userIds: [permanent, running, expired, folderOnly, elsewhere]
      });

      // Assert
      expect(holders).toEqual(new Set([permanent, running]));
      expect(await store.findUserIdsWithActivePrivilege({ projectId, userIds: [] })).toEqual(new Set());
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

    test("should leave expired temporary privileges out of the count", async () => {
      // Setup
      const { store, newProject } = await makeFixture();
      const { projectId, userId } = await newProject();
      const actor = Actor.user(userId);
      const base = { projectId, actor, rules: readSecrets };
      await store.insert(Privilege.create({ ...base, name: "permanent", isTemporary: false }));
      await store.insert(
        Privilege.create({
          ...base,
          name: "live",
          isTemporary: true,
          temporaryRange: "1h",
          temporaryAccessStartTime: new Date(Date.now() - 30 * 60 * 1000)
        })
      );
      await store.insert(
        Privilege.create({
          ...base,
          name: "expired",
          isTemporary: true,
          temporaryRange: "1h",
          temporaryAccessStartTime: new Date(Date.now() - 2 * 60 * 60 * 1000)
        })
      );

      // Action
      const count = await store.countForActor({ projectId, actor });

      // Assert
      expect(count).toBe(2);
      expect(await store.listForActor({ projectId, actor })).toHaveLength(3);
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
      expect(deleted.count).toBe(1);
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
      expect(deleted.count).toBe(2);
    });

    test("should report the approval grants behind the privileges it deletes for actors leaving the orgs", async () => {
      // Setup
      const { store, newProject, newGrantId } = await makeFixture();
      const { orgId, projectId, userId, identityId } = await newProject();
      const grant = async (actor: Actor<TPrivilegeHolderKind>, privilegeName: string, withGrant: boolean) => {
        const created = Privilege.create({
          projectId,
          actor,
          name: privilegeName,
          rules: readSecrets,
          isTemporary: false
        });
        const grantId = withGrant ? await newGrantId(projectId) : null;
        await store.insert(Privilege.restore({ ...created.toJSON(), grantId }));
        return grantId;
      };
      const userGrantId = await grant(Actor.user(userId), "user-granted", true);
      await grant(Actor.user(userId), "user-plain", false);
      const identityGrantId = await grant(Actor.identity(identityId), "identity-granted", true);

      // Action
      const deleted = await store.deleteForActorsInOrgs({
        orgIds: [orgId],
        userIds: [userId],
        identityIds: [identityId]
      });

      // Assert
      expect(deleted.count).toBe(3);
      expect([...deleted.grantIds].sort()).toEqual([userGrantId, identityGrantId].sort());
    });

    test("should report the approval grants behind the unreachable privileges it deletes, and only those", async () => {
      // Setup
      const { store, newProject, newGrantId, seed } = await makeFixture();
      const { orgId, projectId: unreached, userId } = await newProject();
      const { projectId: reached } = await newProject({ orgId });
      await seed.membership({ scope: AccessScope.Project, orgId, projectId: reached, actor: { userId } });
      const grant = async (projectId: string, privilegeName: string) => {
        const created = Privilege.create({
          projectId,
          actor: Actor.user(userId),
          name: privilegeName,
          rules: readSecrets,
          isTemporary: false
        });
        const grantId = await newGrantId(projectId);
        await store.insert(Privilege.restore({ ...created.toJSON(), grantId }));
        return grantId;
      };
      const goneGrantId = await grant(unreached, "unreached");
      await grant(reached, "reached");

      // Action
      const deleted = await store.deleteUnreachableForActorsInOrgs({
        orgIds: [orgId],
        userIds: [userId],
        identityIds: []
      });

      // Assert
      expect(deleted).toEqual({ count: 1, grantIds: [goneGrantId] });
    });

    test("should delete only the privileges whose holder no longer reaches the project directly or through a group", async () => {
      // Setup
      const { store, newProject, addFolderGrant, seed } = await makeFixture();
      const { orgId, projectId: unreached, userId, identityId } = await newProject();
      const { projectId: direct } = await newProject({ orgId });
      const { projectId: viaGroup } = await newProject({ orgId });
      const { projectId: otherOrgProject } = await newProject();
      const user = Actor.user(userId);
      const identity = Actor.identity(identityId);
      await seed.membership({ scope: AccessScope.Project, orgId, projectId: direct, actor: { userId } });
      const group = await seed.group({ orgId });
      await seed.groupMember({ groupId: group.id, userId });
      await seed.groupMember({ groupId: group.id, identityId });
      await seed.membership({ scope: AccessScope.Project, orgId, projectId: viaGroup, actor: { groupId: group.id } });
      const grant = (actor: Actor<TPrivilegeHolderKind>, inProject: string, privilegeName: string) =>
        store.insert(
          Privilege.create({ projectId: inProject, actor, name: privilegeName, rules: readSecrets, isTemporary: false })
        );
      const gone = [await grant(user, unreached, "unreached"), await grant(identity, unreached, "identity-unreached")];
      const folderGrantId = await addFolderGrant({ projectId: unreached, actor: user, name: "folder" });
      const kept = [
        await grant(user, direct, "direct"),
        await grant(user, viaGroup, "via-group"),
        await grant(identity, viaGroup, "identity-via-group"),
        await grant(user, otherOrgProject, "other-org")
      ];

      // Action
      const deleted = await store.deleteUnreachableForActorsInOrgs({
        orgIds: [orgId],
        userIds: [userId],
        identityIds: [identityId]
      });

      // Assert
      expect(deleted.count).toBe(3);
      for (const privilege of [...gone, { id: folderGrantId }]) {
        // eslint-disable-next-line no-await-in-loop
        expect(await store.findById(privilege.id)).toBeNull();
      }
      for (const privilege of kept) {
        // eslint-disable-next-line no-await-in-loop
        expect(await store.findById(privilege.id)).not.toBeNull();
      }
    });
  });
};
