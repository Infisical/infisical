import { randomUUID } from "node:crypto";

import {
  AccessScope,
  OrgMembershipRole,
  OrgMembershipStatus,
  ProjectMembershipRole,
  RESOURCE_SCOPE
} from "@app/db/schemas";
import { ActorType } from "@app/lib/auth/actor-types";

import { ActorRef } from "../models/actor-ref";
import { Membership, TMembershipScope } from "../models/membership";
import { TMembershipQueryStore, TMembershipStore, TPrivilegeWriteStore } from "../services/dependencies";
import { PAST, TGrantSeeder } from "./grant-fixture";
import { InMemoryGrantSeeder } from "./in-memory-grant-seeder";
import { InMemoryGrantStore } from "./in-memory-grant-store";
import { InMemoryMembershipQueryStore } from "./in-memory-membership-query-store";
import { InMemoryMembershipStore } from "./in-memory-membership-store";
import { InMemoryPrivilegeWriteStore } from "./in-memory-privilege-write-store";

// Orgs, projects, users and identities aren't owned by any store here, so each backend creates its own.
export type TMembershipStoreFixture = {
  membershipStore: TMembershipStore;
  membershipQueryStore: TMembershipQueryStore;
  privilegeWriteStore: TPrivilegeWriteStore;
  seed: TGrantSeeder;
  newOrg: () => Promise<string>;
  newProject: (orgId: string) => Promise<string>;
  newUser: () => Promise<string>;
  newIdentity: (orgId: string) => Promise<string>;
};

export const inMemoryMembershipStoreFixture = async (): Promise<TMembershipStoreFixture> => {
  const grantStore = new InMemoryGrantStore();
  return {
    membershipStore: new InMemoryMembershipStore(grantStore),
    membershipQueryStore: new InMemoryMembershipQueryStore(grantStore),
    privilegeWriteStore: new InMemoryPrivilegeWriteStore(grantStore),
    seed: new InMemoryGrantSeeder(grantStore),
    newOrg: async () => randomUUID(),
    newProject: async () => randomUUID(),
    newUser: async () => randomUUID(),
    newIdentity: async () => randomUUID()
  };
};

const FUTURE = () => new Date(Date.now() + 60 * 60 * 1000).toISOString();

export const describeMembershipStoreContract = (name: string, setup: () => Promise<TMembershipStoreFixture>) => {
  const arrange = async () => {
    const fixture = await setup();
    const orgId = await fixture.newOrg();
    const projectId = await fixture.newProject(orgId);
    const orgScope: TMembershipScope = { scope: AccessScope.Organization, orgId };
    const projectScope: TMembershipScope = { scope: AccessScope.Project, orgId, projectId };
    const insertMember = async (scope: TMembershipScope, actor: ActorRef, role = "member", customRoleId?: string) => {
      const membership = Membership.create({
        scope,
        actor,
        roles: [{ role, isTemporary: false }],
        customRoleIds: customRoleId ? new Map([[role, customRoleId]]) : new Map()
      });
      await fixture.membershipStore.insert(membership);
      return membership;
    };
    return { ...fixture, orgId, projectId, orgScope, projectScope, insertMember };
  };

  describe(`MembershipStore contract (${name})`, () => {
    describe("insert", () => {
      test("should store the membership with its roles, custom roles resolved to their slug", async () => {
        // Setup
        const { seed, membershipStore, projectScope, projectId, newUser, insertMember } = await arrange();
        const role = await seed.role({ owner: { projectId }, slug: `role-${randomUUID()}` });
        const actor = ActorRef.user(await newUser());
        await insertMember(projectScope, actor, role.slug, role.id);

        // Action
        const [found] = await membershipStore.findByActors(projectScope, [actor]);

        // Assert
        expect(found.roles.map((assignment) => [assignment.role, assignment.effectiveSlug])).toEqual([
          [ProjectMembershipRole.Custom, role.slug]
        ]);
      });
    });

    describe("findByActors", () => {
      test("should return only memberships in the given scope", async () => {
        // Setup
        const { membershipStore, projectScope, orgScope, orgId, newProject, newUser, insertMember } = await arrange();
        const actor = ActorRef.user(await newUser());
        await insertMember(orgScope, actor);
        await insertMember({ scope: AccessScope.Project, orgId, projectId: await newProject(orgId) }, actor);
        const inProject = await insertMember(projectScope, actor);

        // Action
        const found = await membershipStore.findByActors(projectScope, [actor]);

        // Assert
        expect(found.map((membership) => membership.id)).toEqual([inProject.id]);
      });
    });

    describe("findDirectInProject", () => {
      test("should find the actor's own project and resource rows in the project, not its org row or a group's", async () => {
        // Setup
        const { membershipStore, projectScope, orgScope, orgId, projectId, newProject, newUser, insertMember } =
          await arrange();
        const actor = ActorRef.user(await newUser());
        const other = ActorRef.user(await newUser());
        await insertMember(orgScope, actor);
        await insertMember({ scope: AccessScope.Project, orgId, projectId: await newProject(orgId) }, actor);
        await insertMember(projectScope, other);
        const resource = await insertMember(
          { scope: RESOURCE_SCOPE, orgId, projectId, resourceType: "pam-folder", resourceId: randomUUID() },
          actor
        );

        // Action
        const found = await membershipStore.findDirectInProject({ orgId, projectId, actor });

        // Assert
        expect(found.map((membership) => membership.id)).toEqual([resource.id]);
      });
    });

    describe("save", () => {
      test("should replace the roles and write the active flag and status", async () => {
        // Setup
        const { membershipStore, orgScope, newUser } = await arrange();
        const actor = ActorRef.user(await newUser());
        const membership = Membership.create({
          scope: orgScope,
          actor,
          roles: [{ role: OrgMembershipRole.Member, isTemporary: false }],
          customRoleIds: new Map(),
          status: OrgMembershipStatus.Invited
        });
        await membershipStore.insert(membership);
        membership.changeRoles([{ role: OrgMembershipRole.Admin, isTemporary: false }], new Map());
        membership.deactivate();
        membership.accept();

        // Action
        await membershipStore.save(membership);

        // Assert
        const found = await membershipStore.findById(membership.id);
        expect(found?.roles.map((assignment) => assignment.role)).toEqual([OrgMembershipRole.Admin]);
        expect([found?.isActive, found?.status]).toEqual([false, OrgMembershipStatus.Accepted]);
      });
    });

    describe("deleteByIds", () => {
      test("should remove the memberships and leave others", async () => {
        // Setup
        const { membershipStore, projectScope, newUser, insertMember } = await arrange();
        const removed = await insertMember(projectScope, ActorRef.user(await newUser()));
        const kept = await insertMember(projectScope, ActorRef.user(await newUser()));

        // Action
        await membershipStore.deleteByIds([removed.id]);

        // Assert
        const left = await membershipStore.listByScope(projectScope, {});
        expect(left.map((membership) => membership.id)).toEqual([kept.id]);
      });
    });

    describe("lockByIds", () => {
      test("should return the ids still present", async () => {
        // Setup
        const { membershipStore, projectScope, newUser, insertMember } = await arrange();
        const present = await insertMember(projectScope, ActorRef.user(await newUser()));

        // Action
        const locked = await membershipStore.lockByIds([randomUUID(), present.id]);

        // Assert
        expect(locked).toEqual([present.id]);
      });
    });

    describe("findByIds", () => {
      test("should return the memberships with those ids, in any scope", async () => {
        // Setup
        const { orgScope, projectScope, membershipStore, newUser, insertMember } = await arrange();
        const inOrg = await insertMember(orgScope, ActorRef.user(await newUser()));
        const inProject = await insertMember(projectScope, ActorRef.user(await newUser()));
        await insertMember(orgScope, ActorRef.user(await newUser()));

        // Action
        const found = await membershipStore.findByIds([inOrg.id, inProject.id, randomUUID()]);

        // Assert
        expect(found.map((membership) => membership.id).sort()).toEqual([inOrg.id, inProject.id].sort());
      });
    });

    describe("deleteProjectMembershipsInOrgs", () => {
      test("should delete only the actors' project memberships in those orgs and return them", async () => {
        // Setup
        const {
          orgId,
          orgScope,
          projectScope,
          membershipStore,
          newOrg,
          newProject,
          newUser,
          newIdentity,
          insertMember
        } = await arrange();
        const [leaver, stayer] = [ActorRef.user(await newUser()), ActorRef.user(await newUser())];
        const identity = ActorRef.identity(await newIdentity(orgId));
        const otherOrgId = await newOrg();
        const otherScope: TMembershipScope = {
          scope: AccessScope.Project,
          orgId: otherOrgId,
          projectId: await newProject(otherOrgId)
        };
        const removedRow = await insertMember(projectScope, leaver);
        const identityRow = await insertMember(projectScope, identity);
        await insertMember(orgScope, leaver);
        await insertMember(projectScope, stayer);
        await insertMember(otherScope, leaver);

        // Action
        const removed = await membershipStore.deleteProjectMembershipsInOrgs({
          orgIds: [orgId],
          userIds: [leaver.id],
          identityIds: [identity.id]
        });

        // Assert
        expect(removed.map((membership) => membership.id).sort()).toEqual([removedRow.id, identityRow.id].sort());
        expect(await membershipStore.findByActors(projectScope, [leaver, identity, stayer])).toHaveLength(1);
        expect(await membershipStore.findByActors(orgScope, [leaver])).toHaveLength(1);
        expect(await membershipStore.findByActors(otherScope, [leaver])).toHaveLength(1);
      });
    });

    describe("deleteResourceMembershipsInProjects", () => {
      test("should delete only the actors' resource memberships under those projects and return them", async () => {
        // Setup
        const { orgId, projectId, projectScope, membershipStore, newProject, newUser, newIdentity, insertMember } =
          await arrange();
        const resourceIn = (inProjectId: string, resourceId: string): TMembershipScope => ({
          scope: RESOURCE_SCOPE,
          orgId,
          projectId: inProjectId,
          resourceType: "pki-application",
          resourceId
        });
        const [leaver, stayer] = [ActorRef.user(await newUser()), ActorRef.user(await newUser())];
        const identity = ActorRef.identity(await newIdentity(orgId));
        const otherProjectId = await newProject(orgId);
        const first = resourceIn(projectId, randomUUID());
        const second = resourceIn(projectId, randomUUID());
        const elsewhere = resourceIn(otherProjectId, randomUUID());
        const removedRows = [
          await insertMember(first, leaver),
          await insertMember(second, leaver),
          await insertMember(first, identity)
        ];
        await insertMember(projectScope, leaver);
        await insertMember(first, stayer);
        await insertMember(elsewhere, leaver);

        // Action
        const removed = await membershipStore.deleteResourceMembershipsInProjects({
          projectIds: [projectId],
          userIds: [leaver.id],
          identityIds: [identity.id]
        });

        // Assert
        expect(removed.map((membership) => membership.id).sort()).toEqual(removedRows.map((row) => row.id).sort());
        expect(await membershipStore.findByActors(first, [leaver, identity, stayer])).toHaveLength(1);
        expect(await membershipStore.findByActors(projectScope, [leaver])).toHaveLength(1);
        expect(await membershipStore.findByActors(elsewhere, [leaver])).toHaveLength(1);
      });
    });

    describe("listByScope", () => {
      test("should list only the given kind of actor when asked", async () => {
        // Setup
        const { membershipStore, projectScope, orgId, newUser, newIdentity, insertMember } = await arrange();
        const identity = await insertMember(projectScope, ActorRef.identity(await newIdentity(orgId)));
        await insertMember(projectScope, ActorRef.user(await newUser()));

        // Action
        const found = await membershipStore.listByScope(projectScope, { actorType: identity.actorRef.type });

        // Assert
        expect(found.map((membership) => membership.id)).toEqual([identity.id]);
      });
    });
  });

  describe(`MembershipQueryStore contract (${name})`, () => {
    describe("countLiveRoleHolders", () => {
      test("should count only active users holding the org role permanently", async () => {
        // Setup
        const { seed, membershipQueryStore, orgId, newUser, newIdentity } = await arrange();
        await seed.membership({
          scope: AccessScope.Organization,
          orgId,
          actor: { userId: await newUser() },
          roles: [{ role: "admin" }]
        });
        await seed.membership({
          scope: AccessScope.Organization,
          orgId,
          actor: { identityId: await newIdentity(orgId) },
          roles: [{ role: "admin" }]
        });
        await seed.membership({
          scope: AccessScope.Organization,
          orgId,
          actor: { userId: await newUser() },
          isActive: false,
          roles: [{ role: "admin" }]
        });
        await seed.membership({
          scope: AccessScope.Organization,
          orgId,
          actor: { userId: await newUser() },
          roles: [{ role: "admin", temporaryAccessEndTime: new Date(FUTURE()) }]
        });

        // Action
        const count = await membershipQueryStore.countLiveRoleHolders({
          scope: { scope: "org", orgId },
          role: "admin"
        });

        // Assert
        expect(count).toBe(1);
      });

      test("should count any actor holding the project role permanently or until a future end", async () => {
        // Setup
        const { seed, membershipQueryStore, orgId, projectId, newUser, newIdentity } = await arrange();
        const scope = { scope: AccessScope.Project as const, orgId, projectId };
        await seed.membership({
          ...scope,
          actor: { identityId: await newIdentity(orgId) },
          roles: [{ role: "admin" }]
        });
        await seed.membership({
          ...scope,
          actor: { userId: await newUser() },
          roles: [{ role: "admin", temporaryAccessEndTime: new Date(FUTURE()) }]
        });
        await seed.membership({
          ...scope,
          actor: { userId: await newUser() },
          roles: [{ role: "admin", temporaryAccessEndTime: PAST() }]
        });

        // Action
        const count = await membershipQueryStore.countLiveRoleHolders({
          scope: { scope: "project", projectId },
          role: "admin"
        });

        // Assert
        expect(count).toBe(2);
      });

      test("should leave out excluded memberships and count only the listed ones when asked", async () => {
        // Setup
        const { seed, membershipQueryStore, orgId, projectId, newUser } = await arrange();
        const scope = { scope: AccessScope.Project as const, orgId, projectId };
        const first = await seed.membership({
          ...scope,
          actor: { userId: await newUser() },
          roles: [{ role: "admin" }]
        });
        await seed.membership({ ...scope, actor: { userId: await newUser() }, roles: [{ role: "admin" }] });
        const countScope = { scope: "project" as const, projectId };

        // Action
        const [excluding, only] = await Promise.all([
          membershipQueryStore.countLiveRoleHolders({
            scope: countScope,
            role: "admin",
            excludeMembershipIds: [first.id]
          }),
          membershipQueryStore.countLiveRoleHolders({ scope: countScope, role: "admin", onlyMembershipIds: [first.id] })
        ]);

        // Assert
        expect([excluding, only]).toEqual([1, 1]);
      });
    });

    describe("findActorsWithActiveOrgAccess", () => {
      test("should grant a group path only to actors with no direct org row", async () => {
        // Setup
        const { seed, membershipQueryStore, orgId, newUser } = await arrange();
        const [direct, deactivated, viaGroup, outsider] = await Promise.all([
          newUser(),
          newUser(),
          newUser(),
          newUser()
        ]);
        const group = await seed.group({ orgId });
        await seed.membership({ scope: AccessScope.Organization, orgId, actor: { groupId: group.id } });
        await seed.membership({ scope: AccessScope.Organization, orgId, actor: { userId: direct } });
        await seed.membership({
          scope: AccessScope.Organization,
          orgId,
          actor: { userId: deactivated },
          isActive: false
        });
        await seed.groupMember({ groupId: group.id, userId: deactivated });
        await seed.groupMember({ groupId: group.id, userId: viaGroup });

        // Action
        const { userIds } = await membershipQueryStore.findActorsWithActiveOrgAccess({
          orgId,
          userIds: [direct, deactivated, viaGroup, outsider],
          identityIds: []
        });

        // Assert
        expect([...userIds].sort()).toEqual([direct, viaGroup].sort());
      });
    });
  });

  describe(`MembershipQueryStore.findActorsWithOrgAccess contract (${name})`, () => {
    test("should count any org row, direct or through a group, whatever its status", async () => {
      // Setup
      const { seed, membershipQueryStore, orgId, newUser } = await arrange();
      const [deactivated, viaInactiveGroup, outsider] = await Promise.all([newUser(), newUser(), newUser()]);
      const group = await seed.group({ orgId });
      await seed.membership({ scope: AccessScope.Organization, orgId, actor: { groupId: group.id }, isActive: false });
      await seed.membership({
        scope: AccessScope.Organization,
        orgId,
        actor: { userId: deactivated },
        isActive: false
      });
      await seed.groupMember({ groupId: group.id, userId: viaInactiveGroup });

      // Action
      const { userIds } = await membershipQueryStore.findActorsWithOrgAccess({
        orgId,
        userIds: [deactivated, viaInactiveGroup, outsider],
        identityIds: []
      });

      // Assert
      expect([...userIds].sort()).toEqual([deactivated, viaInactiveGroup].sort());
    });
  });

  describe(`MembershipQueryStore.findReachableProjects contract (${name})`, () => {
    test("should list the projects reached directly or through a group, direct winning, and nothing else", async () => {
      // Setup
      const { seed, membershipQueryStore, orgId, projectId, newProject, newUser } = await arrange();
      const [user, someoneElse] = [await newUser(), await newUser()];
      const [viaGroup, both, theirs] = [await newProject(orgId), await newProject(orgId), await newProject(orgId)];
      const group = await seed.group({ orgId });
      await seed.groupMember({ groupId: group.id, userId: user });
      await seed.membership({ scope: AccessScope.Project, orgId, projectId, actor: { userId: user } });
      await seed.membership({ scope: AccessScope.Project, orgId, projectId: viaGroup, actor: { groupId: group.id } });
      await seed.membership({ scope: AccessScope.Project, orgId, projectId: both, actor: { groupId: group.id } });
      await seed.membership({ scope: AccessScope.Project, orgId, projectId: both, actor: { userId: user } });
      await seed.membership({ scope: AccessScope.Project, orgId, projectId: theirs, actor: { userId: someoneElse } });
      await seed.membership({ scope: AccessScope.Organization, orgId, actor: { userId: user } });

      // Action
      const reachable = await membershipQueryStore.findReachableProjects({ type: ActorType.USER, id: user });

      // Assert
      expect(reachable.sort((a, b) => a.projectId.localeCompare(b.projectId))).toEqual(
        [
          { projectId, isDirect: true },
          { projectId: viaGroup, isDirect: false },
          { projectId: both, isDirect: true }
        ].sort((a, b) => a.projectId.localeCompare(b.projectId))
      );
    });

    test("should follow an identity's own groups, not a user's", async () => {
      // Setup
      const { seed, membershipQueryStore, orgId, projectId, newIdentity } = await arrange();
      const identity = await newIdentity(orgId);
      const group = await seed.group({ orgId });
      await seed.groupMember({ groupId: group.id, identityId: identity });
      await seed.membership({ scope: AccessScope.Project, orgId, projectId, actor: { groupId: group.id } });

      // Action
      const reachable = await membershipQueryStore.findReachableProjects({ type: ActorType.IDENTITY, id: identity });

      // Assert
      expect(reachable).toEqual([{ projectId, isDirect: false }]);
    });
  });

  describe(`MembershipQueryStore.findOrgsWithActiveMembership contract (${name})`, () => {
    test("should let a direct row decide, and a group row only where there is none", async () => {
      // Setup
      const { seed, membershipQueryStore, newOrg, newUser } = await arrange();
      const user = await newUser();
      const [active, deactivated, viaGroup, inactiveGroup, unlisted] = await Promise.all([
        newOrg(),
        newOrg(),
        newOrg(),
        newOrg(),
        newOrg()
      ]);
      await seed.membership({ scope: AccessScope.Organization, orgId: active, actor: { userId: user } });
      await seed.membership({
        scope: AccessScope.Organization,
        orgId: deactivated,
        actor: { userId: user },
        isActive: false
      });
      const groupInDeactivated = await seed.group({ orgId: deactivated });
      await seed.groupMember({ groupId: groupInDeactivated.id, userId: user });
      await seed.membership({
        scope: AccessScope.Organization,
        orgId: deactivated,
        actor: { groupId: groupInDeactivated.id }
      });
      const group = await seed.group({ orgId: viaGroup });
      await seed.groupMember({ groupId: group.id, userId: user });
      await seed.membership({ scope: AccessScope.Organization, orgId: viaGroup, actor: { groupId: group.id } });
      const idleGroup = await seed.group({ orgId: inactiveGroup });
      await seed.groupMember({ groupId: idleGroup.id, userId: user });
      await seed.membership({
        scope: AccessScope.Organization,
        orgId: inactiveGroup,
        actor: { groupId: idleGroup.id },
        isActive: false
      });
      await seed.membership({ scope: AccessScope.Organization, orgId: unlisted, actor: { userId: user } });

      // Action
      const orgs = await membershipQueryStore.findOrgsWithActiveMembership({
        actor: { type: ActorType.USER, id: user },
        orgIds: [active, deactivated, viaGroup, inactiveGroup]
      });

      // Assert
      expect([...orgs].sort()).toEqual([active, viaGroup].sort());
    });
  });

  describe(`PrivilegeWriteStore contract (${name})`, () => {
    test("should delete the actor's privileges in the project and nowhere else", async () => {
      // Setup
      const { seed, privilegeWriteStore, orgId, projectId, projectScope, newProject, newUser } = await arrange();
      const userId = await newUser();
      await seed.privilege({ actor: { userId }, projectId });
      await seed.privilege({ actor: { userId }, projectId: await newProject(orgId) });
      await seed.privilege({ actor: { userId: await newUser() }, projectId });

      // Action
      const deleted = await privilegeWriteStore.deleteForActorInScope({
        scope: projectScope,
        actor: ActorRef.user(userId)
      });

      // Assert
      expect(deleted).toBe(1);
    });

    test("should delete the actors' privileges in the listed projects only", async () => {
      // Setup
      const { seed, privilegeWriteStore, orgId, projectId, newProject, newUser } = await arrange();
      const [leaver, stayer] = [await newUser(), await newUser()];
      await seed.privilege({ actor: { userId: leaver }, projectId });
      await seed.privilege({ actor: { userId: leaver }, projectId: await newProject(orgId) });
      await seed.privilege({ actor: { userId: stayer }, projectId });

      // Action
      const deleted = await privilegeWriteStore.deleteForActorsInProjects({
        projectIds: [projectId],
        userIds: [leaver],
        identityIds: []
      });

      // Assert
      expect(deleted).toBe(1);
    });
  });
};
