import { randomUUID } from "node:crypto";

import {
  AccessScope,
  OrgMembershipRole,
  OrgMembershipStatus,
  ProjectMembershipRole,
  ProjectType,
  RESOURCE_SCOPE
} from "@app/db/schemas";
import { Actor } from "@app/domains/lib/actor-context";
import { ActorType } from "@app/lib/auth/actor-types";
import { OrderByDirection } from "@app/lib/types";

import { Membership, TMembershipScope } from "../models/membership";
import { GroupMembershipOrderBy, TMembershipStore, TPrivilegeStore } from "../services/dependencies";
import { PAST, TGrantSeeder } from "./grant-fixture";
import { InMemoryGrantSeeder } from "./in-memory-grant-seeder";
import { InMemoryGrantStore } from "./in-memory-grant-store";
import { InMemoryMembershipStore, TInMemoryProjectRow } from "./in-memory-membership-store";
import { InMemoryPrivilegeStore } from "./in-memory-privilege-store";

// Orgs, projects, users and identities aren't owned by any store here, so each backend creates its own.
export type TNewProjectOverrides = { name?: string; type?: ProjectType; deleteAfter?: Date };

export type TMembershipStoreFixture = {
  membershipStore: TMembershipStore;
  privilegeStore: TPrivilegeStore;
  seed: TGrantSeeder;
  newOrg: () => Promise<string>;
  newProject: (orgId: string, overrides?: TNewProjectOverrides) => Promise<string>;
  newUser: () => Promise<string>;
  newIdentity: (orgId: string) => Promise<string>;
};

export const inMemoryMembershipStoreFixture = async (): Promise<TMembershipStoreFixture> => {
  const grantStore = new InMemoryGrantStore();
  const membershipStore = new InMemoryMembershipStore(grantStore);
  const projects = new Map<string, TInMemoryProjectRow>();
  const privilegeStore = new InMemoryPrivilegeStore(grantStore);
  membershipStore.useProjects(() => [...projects.values()]);
  privilegeStore.useProjects(() => [...projects.values()]);
  return {
    membershipStore,
    privilegeStore,
    seed: new InMemoryGrantSeeder(grantStore),
    newOrg: async () => randomUUID(),
    newProject: async (orgId, { name, type = ProjectType.SecretManager, deleteAfter = null } = {}) => {
      const id = randomUUID();
      projects.set(id, { id, orgId, name: name ?? `project-${id}`, type, deleteAfter });
      return id;
    },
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
    const insertMember = async (scope: TMembershipScope, actor: Actor, role = "member", customRoleId?: string) => {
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
        const actor = Actor.user(await newUser());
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
      test("should list roles saved together by slug, whatever their row ids", async () => {
        // Setup
        const { seed, membershipStore, projectScope, projectId, newUser } = await arrange();
        const suffix = randomUUID();
        const slugs = [`role-c-${suffix}`, `role-a-${suffix}`, `role-b-${suffix}`];
        const customRoleIds = new Map<string, string>();
        await Promise.all(
          slugs.map(async (slug) => {
            const role = await seed.role({ owner: { projectId }, slug });
            customRoleIds.set(slug, role.id);
          })
        );
        const actor = Actor.user(await newUser());
        const created = Membership.create({
          scope: projectScope,
          actor,
          roles: slugs.map((role) => ({ role, isTemporary: false })),
          customRoleIds
        }).toJSON();
        const descendingIds = [randomUUID(), randomUUID(), randomUUID()].sort().reverse();
        const bySlug = [...slugs].sort();
        await membershipStore.insert(
          Membership.restore({
            ...created,
            roles: created.roles.map((role) => ({
              ...role,
              id: descendingIds[bySlug.indexOf(role.customRoleSlug as string)]
            }))
          })
        );

        // Action
        const [found] = await membershipStore.findByActors(projectScope, [actor]);

        // Assert
        expect(found.roles.map((assignment) => assignment.effectiveSlug)).toEqual(bySlug);
      });

      test("should return only memberships in the given scope", async () => {
        // Setup
        const { membershipStore, projectScope, orgScope, orgId, newProject, newUser, insertMember } = await arrange();
        const actor = Actor.user(await newUser());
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
        const actor = Actor.user(await newUser());
        const other = Actor.user(await newUser());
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
        const actor = Actor.user(await newUser());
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

      test("should keep the role rows when only the active flag and status change", async () => {
        // Setup
        const { membershipStore, orgScope, newUser } = await arrange();
        const membership = Membership.create({
          scope: orgScope,
          actor: Actor.user(await newUser()),
          roles: [{ role: OrgMembershipRole.Member, isTemporary: false }],
          customRoleIds: new Map(),
          status: OrgMembershipStatus.Invited
        });
        await membershipStore.insert(membership);
        const before = await membershipStore.findById(membership.id);
        const rolesBefore = before?.roles.map((role) => role.toJSON());
        before?.deactivate();
        before?.accept();

        // Action
        await membershipStore.save(before as Membership);

        // Assert
        const found = await membershipStore.findById(membership.id);
        expect(found?.roles.map((role) => role.toJSON())).toEqual(rolesBefore);
      });
    });

    describe("deleteByIds", () => {
      test("should remove the memberships and leave others", async () => {
        // Setup
        const { membershipStore, projectScope, newUser, insertMember } = await arrange();
        const removed = await insertMember(projectScope, Actor.user(await newUser()));
        const kept = await insertMember(projectScope, Actor.user(await newUser()));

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
        const present = await insertMember(projectScope, Actor.user(await newUser()));

        // Action
        const locked = await membershipStore.lockByIds([randomUUID(), present.id]);

        // Assert
        expect(locked).toEqual([present.id]);
      });
    });

    describe("findByIds", () => {
      test("should return only the scope's memberships with those ids, of the given actor kind", async () => {
        // Setup
        const { orgScope, projectScope, membershipStore, newUser, newIdentity, insertMember } = await arrange();
        const inOrg = await insertMember(orgScope, Actor.user(await newUser()));
        const inProject = await insertMember(projectScope, Actor.user(await newUser()));
        const identityInOrg = await insertMember(orgScope, Actor.identity(await newIdentity(orgScope.orgId)));
        await insertMember(orgScope, Actor.user(await newUser()));
        const ids = [inOrg.id, inProject.id, identityInOrg.id, randomUUID()];

        // Action
        const inScope = await membershipStore.findByIds(orgScope, ids);
        const usersOnly = await membershipStore.findByIds(orgScope, ids, { actorType: ActorType.USER });

        // Assert
        expect(inScope.map((membership) => membership.id).sort()).toEqual([inOrg.id, identityInOrg.id].sort());
        expect(usersOnly.map((membership) => membership.id)).toEqual([inOrg.id]);
        expect(usersOnly[0].roles.length).toBeGreaterThan(0);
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
        const [leaver, stayer] = [Actor.user(await newUser()), Actor.user(await newUser())];
        const identity = Actor.identity(await newIdentity(orgId));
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
        const [leaver, stayer] = [Actor.user(await newUser()), Actor.user(await newUser())];
        const identity = Actor.identity(await newIdentity(orgId));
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

    describe("deleteResourceMembershipsInOrgs", () => {
      test("should delete the actors' resource memberships in the orgs' projects only and return them", async () => {
        // Setup
        const { orgId, projectId, projectScope, membershipStore, newOrg, newProject, newUser, insertMember } =
          await arrange();
        const otherOrg = await newOrg();
        const otherProject = await newProject(otherOrg);
        const resource = (scopeOrgId: string, inProjectId: string): TMembershipScope => ({
          scope: RESOURCE_SCOPE,
          orgId: scopeOrgId,
          projectId: inProjectId,
          resourceType: "pki-application",
          resourceId: randomUUID()
        });
        const [leaver, stayer] = [Actor.user(await newUser()), Actor.user(await newUser())];
        const inOrg = resource(orgId, projectId);
        const elsewhere = resource(otherOrg, otherProject);
        const removedRow = await insertMember(inOrg, leaver);
        await insertMember(inOrg, stayer);
        await insertMember(elsewhere, leaver);
        await insertMember(projectScope, leaver);

        // Action
        const removed = await membershipStore.deleteResourceMembershipsInOrgs({
          orgIds: [orgId],
          userIds: [leaver.id],
          identityIds: []
        });

        // Assert
        expect(removed.map((membership) => membership.id)).toEqual([removedRow.id]);
        expect(await membershipStore.findByActors(elsewhere, [leaver])).toHaveLength(1);
        expect(await membershipStore.findByActors(projectScope, [leaver])).toHaveLength(1);
      });
    });

    describe("listByScope", () => {
      test("should list only the given kind of actor when asked", async () => {
        // Setup
        const { membershipStore, projectScope, orgId, newUser, newIdentity, insertMember } = await arrange();
        const identity = await insertMember(projectScope, Actor.identity(await newIdentity(orgId)));
        await insertMember(projectScope, Actor.user(await newUser()));

        // Action
        const found = await membershipStore.listByScope(projectScope, { actorType: identity.actor.type });

        // Assert
        expect(found.map((membership) => membership.id)).toEqual([identity.id]);
      });
    });
  });

  describe(`MembershipStore access checks contract (${name})`, () => {
    describe("countLiveRoleHolders", () => {
      const ANY_ACTOR = { usersOnly: false, countsUnexpiredTemporary: true };

      test("should count only active users holding the org role permanently", async () => {
        // Setup
        const { seed, membershipStore, orgId, newUser, newIdentity } = await arrange();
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
        const count = await membershipStore.countLiveRoleHolders({
          scope: { scope: "org", orgId },
          role: "admin",
          holders: { usersOnly: true, countsUnexpiredTemporary: false }
        });

        // Assert
        expect(count).toBe(1);
      });

      test("should count any actor holding the project role permanently or until a future end", async () => {
        // Setup
        const { seed, membershipStore, orgId, projectId, newUser, newIdentity } = await arrange();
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
        const count = await membershipStore.countLiveRoleHolders({
          scope: { scope: "project", projectId },
          role: "admin",
          holders: ANY_ACTOR
        });

        // Assert
        expect(count).toBe(2);
      });

      test("should leave out excluded memberships and count only the listed ones when asked", async () => {
        // Setup
        const { seed, membershipStore, orgId, projectId, newUser } = await arrange();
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
          membershipStore.countLiveRoleHolders({
            scope: countScope,
            role: "admin",
            holders: ANY_ACTOR,
            excludeMembershipIds: [first.id]
          }),
          membershipStore.countLiveRoleHolders({
            scope: countScope,
            role: "admin",
            holders: ANY_ACTOR,
            onlyMembershipIds: [first.id]
          })
        ]);

        // Assert
        expect([excluding, only]).toEqual([1, 1]);
      });

      test("should count only the listed holders, and none for an empty list", async () => {
        // Setup
        const { seed, membershipStore, orgId, projectId, newUser } = await arrange();
        const scope = { scope: AccessScope.Project as const, orgId, projectId };
        const listed = await seed.membership({
          ...scope,
          actor: { userId: await newUser() },
          roles: [{ role: "admin" }]
        });
        await seed.membership({ ...scope, actor: { userId: await newUser() }, roles: [{ role: "admin" }] });
        const countScope = { scope: "project" as const, projectId };

        // Action
        const [onlyListed, onlyNone] = await Promise.all([
          membershipStore.countLiveRoleHolders({
            scope: countScope,
            role: "admin",
            holders: ANY_ACTOR,
            onlyMembershipIds: [listed.id]
          }),
          membershipStore.countLiveRoleHolders({
            scope: countScope,
            role: "admin",
            holders: ANY_ACTOR,
            onlyMembershipIds: []
          })
        ]);

        // Assert
        expect([onlyListed, onlyNone]).toEqual([1, 0]);
      });
    });

    describe("findActorsWithActiveOrgAccess", () => {
      test("should grant a group path only to actors with no direct org row", async () => {
        // Setup
        const { seed, membershipStore, orgId, newUser } = await arrange();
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
        const { userIds } = await membershipStore.findActorsWithActiveOrgAccess({
          orgId,
          userIds: [direct, deactivated, viaGroup, outsider],
          identityIds: []
        });

        // Assert
        expect([...userIds].sort()).toEqual([direct, viaGroup].sort());
      });
    });

    describe("listIdentitiesWithActiveOrgAccess", () => {
      test("should list the org's identities by the same rule as findActorsWithActiveOrgAccess", async () => {
        // Setup
        const { seed, membershipStore, orgId, newOrg, newIdentity } = await arrange();
        const [direct, deactivated, viaGroup, viaInactiveGroup, outsider] = await Promise.all(
          Array.from({ length: 5 }, () => newIdentity(orgId))
        );
        const [group, inactiveGroup] = await Promise.all([seed.group({ orgId }), seed.group({ orgId })]);
        await seed.membership({ scope: AccessScope.Organization, orgId, actor: { groupId: group.id } });
        await seed.membership({
          scope: AccessScope.Organization,
          orgId,
          actor: { groupId: inactiveGroup.id },
          isActive: false
        });
        await seed.membership({ scope: AccessScope.Organization, orgId, actor: { identityId: direct } });
        await seed.membership({
          scope: AccessScope.Organization,
          orgId,
          actor: { identityId: deactivated },
          isActive: false
        });
        await seed.groupMember({ groupId: group.id, identityId: deactivated });
        await seed.groupMember({ groupId: group.id, identityId: viaGroup });
        await seed.groupMember({ groupId: inactiveGroup.id, identityId: viaInactiveGroup });
        await seed.membership({
          scope: AccessScope.Organization,
          orgId: await newOrg(),
          actor: { identityId: outsider }
        });

        // Action
        const listed = await membershipStore.listIdentitiesWithActiveOrgAccess(orgId);

        // Assert
        const { identityIds: found } = await membershipStore.findActorsWithActiveOrgAccess({
          orgId,
          userIds: [],
          identityIds: [direct, deactivated, viaGroup, viaInactiveGroup, outsider]
        });
        expect([...listed].sort()).toEqual([direct, viaGroup].sort());
        expect([...listed].sort()).toEqual([...found].sort());
      });
    });

    describe("listDirectIdentityIds", () => {
      test("should list identities with their own row in the scope, active or not, and leave out group members", async () => {
        // Setup
        const { seed, membershipStore, orgId, projectId, newProject, newIdentity } = await arrange();
        const otherProjectId = await newProject(orgId);
        const [direct, inactive, viaGroup, elsewhere] = await Promise.all(
          Array.from({ length: 4 }, () => newIdentity(orgId))
        );
        const group = await seed.group({ orgId });
        await seed.groupMember({ groupId: group.id, identityId: viaGroup });
        const projectRow = (actor: { identityId: string } | { groupId: string }, inProject: string, isActive = true) =>
          seed.membership({ scope: AccessScope.Project, orgId, projectId: inProject, actor, isActive });
        await projectRow({ identityId: direct }, projectId);
        await projectRow({ identityId: inactive }, projectId, false);
        await projectRow({ groupId: group.id }, projectId);
        await projectRow({ identityId: elsewhere }, otherProjectId);
        const scope = { scope: AccessScope.Project, orgId, projectId } as const;

        // Action
        const all = await membershipStore.listDirectIdentityIds(scope, {});
        const some = await membershipStore.listDirectIdentityIds(scope, { identityIds: [direct, elsewhere] });

        // Assert
        expect([...all].sort()).toEqual([direct, inactive].sort());
        expect([...some]).toEqual([direct]);
        expect((await membershipStore.listDirectIdentityIds(scope, { identityIds: [] })).size).toBe(0);
      });
    });

    describe("findProjectMemberIds", () => {
      test("should find users directly or through a group and groups directly, active or not", async () => {
        // Setup
        const { seed, membershipStore, orgId, projectId, newProject, newUser } = await arrange();
        const otherProjectId = await newProject(orgId);
        const [direct, inactive, viaGroup, elsewhere, outside] = await Promise.all(
          Array.from({ length: 5 }, () => newUser())
        );
        const [inProject, inactiveGroup, otherGroup] = await Promise.all(
          Array.from({ length: 3 }, () => seed.group({ orgId }))
        );
        await seed.groupMember({ groupId: inProject.id, userId: viaGroup });
        await seed.groupMember({ groupId: otherGroup.id, userId: elsewhere });
        const projectRow = (actor: { userId: string } | { groupId: string }, inProjectId: string, isActive = true) =>
          seed.membership({ scope: AccessScope.Project, orgId, projectId: inProjectId, actor, isActive });
        await projectRow({ userId: direct }, projectId);
        await projectRow({ userId: inactive }, projectId, false);
        await projectRow({ groupId: inProject.id }, projectId);
        await projectRow({ groupId: inactiveGroup.id }, projectId, false);
        await projectRow({ groupId: otherGroup.id }, otherProjectId);

        // Action
        const found = await membershipStore.findProjectMemberIds({
          projectId,
          userIds: [direct, inactive, viaGroup, elsewhere, outside],
          groupIds: [inProject.id, inactiveGroup.id, otherGroup.id]
        });

        // Assert
        expect([...found.userIds].sort()).toEqual([direct, inactive, viaGroup].sort());
        expect([...found.groupIds].sort()).toEqual([inProject.id, inactiveGroup.id].sort());
      });
    });

    describe("countIdentitiesInProjects", () => {
      test("should count each identity with an active row once, directly or through a group", async () => {
        // Setup
        const { seed, membershipStore, orgId, projectId, newProject, newIdentity, newUser } = await arrange();
        const otherProjectId = await newProject(orgId);
        const outsideProjectId = await newProject(orgId);
        const [direct, viaGroup, both, inactive, elsewhere] = await Promise.all(
          Array.from({ length: 5 }, () => newIdentity(orgId))
        );
        const group = await seed.group({ orgId });
        await seed.groupMember({ groupId: group.id, identityId: viaGroup });
        await seed.groupMember({ groupId: group.id, identityId: both });
        await seed.groupMember({ groupId: group.id, userId: await newUser() });
        const projectRow = (actor: { identityId: string } | { groupId: string }, inProject: string, isActive = true) =>
          seed.membership({ scope: AccessScope.Project, orgId, projectId: inProject, actor, isActive });
        await projectRow({ identityId: direct }, projectId);
        await projectRow({ groupId: group.id }, otherProjectId);
        await projectRow({ identityId: both }, projectId);
        await projectRow({ identityId: inactive }, projectId, false);
        await projectRow({ identityId: elsewhere }, outsideProjectId);

        // Action
        const count = await membershipStore.countIdentitiesInProjects([projectId, otherProjectId]);

        // Assert
        expect(count).toBe(3);
        expect(await membershipStore.countIdentitiesInProjects([])).toBe(0);
      });
    });

    describe("listScopeIdentityMemberships", () => {
      test("should read the org's identity memberships and the listed projects', without a role too", async () => {
        // Setup
        const { seed, membershipStore, orgId, projectId, newOrg, newProject, newIdentity, newUser } = await arrange();
        const otherProjectId = await newProject(orgId);
        const [orgOnly, inProject, roleless, otherOrgIdentity] = await Promise.all(
          Array.from({ length: 4 }, () => newIdentity(orgId))
        );
        const otherOrgId = await newOrg();
        const orgRow = await seed.membership({
          scope: AccessScope.Organization,
          orgId,
          actor: { identityId: orgOnly }
        });
        const projectRow = await seed.membership({
          scope: AccessScope.Project,
          orgId,
          projectId,
          actor: { identityId: inProject }
        });
        const rolelessRow = await seed.membership({
          scope: AccessScope.Organization,
          orgId,
          actor: { identityId: roleless },
          roles: []
        });
        const otherProjectRow = await seed.membership({
          scope: AccessScope.Project,
          orgId,
          projectId: otherProjectId,
          actor: { identityId: orgOnly }
        });
        await seed.membership({
          scope: AccessScope.Organization,
          orgId: otherOrgId,
          actor: { identityId: otherOrgIdentity }
        });
        await seed.membership({ scope: AccessScope.Organization, orgId, actor: { userId: await newUser() } });
        const group = await seed.group({ orgId });
        await seed.membership({ scope: AccessScope.Organization, orgId, actor: { groupId: group.id } });
        const ids = (rows: { id: string }[]) => rows.map((row) => row.id).sort();

        // Action
        const orgAndProject = await membershipStore.listScopeIdentityMemberships({
          orgId,
          includeOrgScope: true,
          projectIds: [projectId]
        });
        const everyProject = await membershipStore.listScopeIdentityMemberships({
          orgId,
          includeOrgScope: false,
          projectIds: "all"
        });
        const oneIdentity = await membershipStore.listScopeIdentityMemberships({
          orgId,
          includeOrgScope: true,
          projectIds: "all",
          identityId: orgOnly
        });

        // Assert
        expect(ids(orgAndProject)).toEqual([orgRow.id, projectRow.id, rolelessRow.id].sort());
        expect(ids(everyProject)).toEqual([projectRow.id, otherProjectRow.id].sort());
        expect(ids(oneIdentity)).toEqual([orgRow.id, otherProjectRow.id].sort());
        expect(
          await membershipStore.listScopeIdentityMemberships({ orgId, includeOrgScope: true, identityId: "not-a-uuid" })
        ).toEqual([]);
        expect(await membershipStore.listScopeIdentityMemberships({ orgId, includeOrgScope: false })).toEqual([]);
      });

      test("should return every column and role, in the order the roles were assigned", async () => {
        // Setup
        const { seed, membershipStore, orgId, newIdentity } = await arrange();
        const identityId = await newIdentity(orgId);
        const custom = await seed.role({ owner: { orgId }, slug: "deployer", permissions: [{ action: "read" }] });
        const loggedIn = new Date("2026-01-02T03:04:05.000Z");
        const row = await seed.membership({
          scope: AccessScope.Organization,
          orgId,
          actor: { identityId },
          lastLoginTime: loggedIn,
          lastLoginAuthMethod: "universal-auth",
          roles: [{ role: "admin" }, { role: "custom", customRoleId: custom.id }, { role: "member" }]
        });
        const rolelessRow = await seed.membership({
          scope: AccessScope.Organization,
          orgId,
          actor: { identityId: await newIdentity(orgId) },
          roles: []
        });
        const assignmentOrder = [...row.roles]
          .sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime() || (a.id < b.id ? -1 : Number(a.id > b.id)))
          .map((role) => role.id);

        // Action
        const memberships = await membershipStore.listScopeIdentityMemberships({ orgId, includeOrgScope: true });

        // Assert
        const byId = new Map(memberships.map((membership) => [membership.id, membership]));
        const detail = byId.get(row.id);
        expect(detail).toMatchObject({
          id: row.id,
          scope: AccessScope.Organization,
          scopeOrgId: orgId,
          actorIdentityId: identityId,
          lastLoginTime: loggedIn,
          lastLoginAuthMethod: "universal-auth"
        });
        expect(detail?.roles.map((role) => role.id)).toEqual(assignmentOrder);
        expect(detail?.roles.find((role) => role.customRoleId === custom.id)).toMatchObject({
          role: "custom",
          customRoleSlug: "deployer",
          customRoleName: "deployer",
          customRolePermissions: [{ action: "read" }],
          isTemporary: false
        });
        expect(detail?.roles.find((role) => role.role === "admin")).toMatchObject({
          customRoleId: null,
          customRoleSlug: null,
          customRolePermissions: null
        });
        expect(byId.get(rolelessRow.id)?.roles).toEqual([]);
      });
    });

    describe("listIdentityOrgLogins", () => {
      test("should return the stamped org rows of these identities in these orgs", async () => {
        // Setup
        const { seed, membershipStore, orgId, projectId, newOrg, newIdentity } = await arrange();
        const subOrgId = await newOrg();
        const [stamped, unstamped, outside] = await Promise.all(Array.from({ length: 3 }, () => newIdentity(orgId)));
        const loggedIn = new Date("2026-02-03T04:05:06.000Z");
        await seed.membership({
          scope: AccessScope.Organization,
          orgId,
          actor: { identityId: stamped },
          lastLoginTime: loggedIn,
          lastLoginAuthMethod: "token-auth"
        });
        await seed.membership({ scope: AccessScope.Organization, orgId: subOrgId, actor: { identityId: stamped } });
        await seed.membership({ scope: AccessScope.Organization, orgId, actor: { identityId: unstamped } });
        await seed.membership({
          scope: AccessScope.Project,
          orgId,
          projectId,
          actor: { identityId: unstamped },
          lastLoginTime: loggedIn
        });
        await seed.membership({
          scope: AccessScope.Organization,
          orgId,
          actor: { identityId: outside },
          lastLoginTime: loggedIn
        });

        // Action
        const logins = await membershipStore.listIdentityOrgLogins({
          orgIds: [orgId, subOrgId],
          identityIds: [stamped, unstamped]
        });

        // Assert
        expect(logins).toEqual([
          { identityId: stamped, orgId, lastLoginTime: loggedIn, lastLoginAuthMethod: "token-auth" }
        ]);
        expect(await membershipStore.listIdentityOrgLogins({ orgIds: [orgId], identityIds: [] })).toEqual([]);
      });
    });
  });

  describe(`MembershipStore.findUsersWithActiveOrgMembership contract (${name})`, () => {
    test("should let a user's own accepted or unset row decide, and an active group's only without one", async () => {
      // Setup
      const { seed, membershipStore, orgId, newOrg, newUser } = await arrange();
      const [direct, unset, deactivated, invitedViaGroup, viaGroup, viaInactiveGroup, viaInvitedGroup, outsider] =
        await Promise.all(Array.from({ length: 8 }, () => newUser()));
      const member = (
        actor: { userId: string } | { groupId: string },
        extra: { isActive?: boolean; status?: OrgMembershipStatus } = {}
      ) =>
        seed.membership({
          scope: AccessScope.Organization,
          orgId,
          actor,
          status: OrgMembershipStatus.Accepted,
          ...extra
        });
      const [group, inactiveGroup, invitedGroup] = [
        await seed.group({ orgId }),
        await seed.group({ orgId }),
        await seed.group({ orgId })
      ];
      await member({ groupId: group.id });
      await member({ groupId: inactiveGroup.id }, { isActive: false });
      await member({ groupId: invitedGroup.id }, { status: OrgMembershipStatus.Invited });
      await member({ userId: direct });
      await member({ userId: unset }, { status: undefined });
      await member({ userId: deactivated }, { isActive: false });
      await member({ userId: invitedViaGroup }, { status: OrgMembershipStatus.Invited });
      await seed.membership({
        scope: AccessScope.Organization,
        orgId: await newOrg(),
        actor: { userId: outsider },
        status: OrgMembershipStatus.Accepted
      });
      for (const userId of [deactivated, invitedViaGroup, viaGroup]) {
        // eslint-disable-next-line no-await-in-loop
        await seed.groupMember({ groupId: group.id, userId });
      }
      await seed.groupMember({ groupId: inactiveGroup.id, userId: viaInactiveGroup });
      await seed.groupMember({ groupId: invitedGroup.id, userId: viaInvitedGroup });

      // Action
      const active = await membershipStore.findUsersWithActiveOrgMembership({
        orgId,
        userIds: [direct, unset, deactivated, invitedViaGroup, viaGroup, viaInactiveGroup, viaInvitedGroup, outsider]
      });

      // Assert
      expect([...active].sort()).toEqual([direct, unset, invitedViaGroup, viaGroup].sort());
      expect(await membershipStore.findUsersWithActiveOrgMembership({ orgId, userIds: [] })).toEqual(new Set());
    });
  });

  describe(`MembershipStore.filterDirectProjectMemberships contract (${name})`, () => {
    test("should keep the projects the actor itself is a member of, in the order given, without duplicates", async () => {
      // Setup
      const { seed, membershipStore, orgId, projectId, newProject, newUser } = await arrange();
      const [user, otherProject, groupProject] = [await newUser(), await newProject(orgId), await newProject(orgId)];
      await seed.membership({ scope: AccessScope.Project, orgId, projectId, actor: { userId: user }, isActive: false });
      await seed.membership({ scope: AccessScope.Project, orgId, projectId: otherProject, actor: { userId: user } });
      const group = await seed.group({ orgId });
      await seed.membership({
        scope: AccessScope.Project,
        orgId,
        projectId: groupProject,
        actor: { groupId: group.id }
      });
      await seed.groupMember({ groupId: group.id, userId: user });

      // Action
      const held = await membershipStore.filterDirectProjectMemberships({
        orgId,
        actor: Actor.user(user),
        projectIds: [otherProject, groupProject, projectId, otherProject]
      });

      // Assert
      expect(held).toEqual([otherProject, projectId]);
    });
  });

  describe(`MembershipStore.findUserGroupsInOrg contract (${name})`, () => {
    test("should list the user's groups that hold a membership in the org", async () => {
      // Setup
      const { seed, membershipStore, orgId, newUser } = await arrange();
      const user = await newUser();
      const [inOrg, notInOrg] = [await seed.group({ orgId }), await seed.group({ orgId })];
      await seed.membership({ scope: AccessScope.Organization, orgId, actor: { groupId: inOrg.id } });
      await seed.groupMember({ groupId: inOrg.id, userId: user });
      await seed.groupMember({ groupId: notInOrg.id, userId: user });

      // Action
      const groups = await membershipStore.findUserGroupsInOrg({ orgId, userId: user });

      // Assert
      expect(groups.map((group) => group.toJSON())).toEqual([
        expect.objectContaining({ id: inOrg.id, name: inOrg.name, slug: inOrg.slug, orgId })
      ]);
    });
  });

  describe(`MembershipStore.findGroupIdsByUserInOrg contract (${name})`, () => {
    test("should list each user's groups that hold a membership in the org, leaving out users with none", async () => {
      // Setup
      const { seed, membershipStore, orgId, newUser } = await arrange();
      const [inBoth, inOne, inNone, notAsked] = [await newUser(), await newUser(), await newUser(), await newUser()];
      const [first, second, notInOrg] = [
        await seed.group({ orgId }),
        await seed.group({ orgId }),
        await seed.group({ orgId })
      ];
      await seed.membership({ scope: AccessScope.Organization, orgId, actor: { groupId: first.id } });
      await seed.membership({ scope: AccessScope.Organization, orgId, actor: { groupId: second.id } });
      await seed.groupMember({ groupId: first.id, userId: inBoth });
      await seed.groupMember({ groupId: second.id, userId: inBoth });
      await seed.groupMember({ groupId: second.id, userId: inOne });
      await seed.groupMember({ groupId: notInOrg.id, userId: inNone });
      await seed.groupMember({ groupId: first.id, userId: notAsked });

      // Action
      const groupIds = await membershipStore.findGroupIdsByUserInOrg({ orgId, userIds: [inBoth, inOne, inNone] });

      // Assert
      expect([...groupIds.keys()].sort()).toEqual([inBoth, inOne].sort());
      expect(groupIds.get(inBoth)?.sort()).toEqual([first.id, second.id].sort());
      expect(groupIds.get(inOne)).toEqual([second.id]);
    });

    test("should return nothing for no users", async () => {
      // Setup
      const { membershipStore, orgId } = await arrange();

      // Action
      const groupIds = await membershipStore.findGroupIdsByUserInOrg({ orgId, userIds: [] });

      // Assert
      expect(groupIds.size).toBe(0);
    });
  });

  describe(`MembershipStore.saveProjectFavorites contract (${name})`, () => {
    test("should write only the favorites of the org membership", async () => {
      // Setup
      const { membershipStore, orgScope, projectId, insertMember, newUser } = await arrange();
      const user = Actor.user(await newUser());
      const membership = await insertMember(orgScope, user);
      membership.deactivate();
      membership.setProjectFavorites([projectId]);

      // Action
      await membershipStore.saveProjectFavorites(membership);

      // Assert
      const [saved] = await membershipStore.findByActors(orgScope, [user]);
      expect(saved.projectFavorites).toEqual([projectId]);
      expect(saved.isActive).toBe(true);
    });
  });

  describe(`MembershipStore.recordUserLogin contract (${name})`, () => {
    test("should stamp only the user's own org membership in that org", async () => {
      // Setup
      const { seed, membershipStore, orgId, newOrg, newUser } = await arrange();
      const [user, someoneElse, otherOrg] = [await newUser(), await newUser(), await newOrg()];
      await seed.membership({ scope: AccessScope.Organization, orgId, actor: { userId: user } });
      await seed.membership({ scope: AccessScope.Organization, orgId: otherOrg, actor: { userId: user } });
      await seed.membership({ scope: AccessScope.Organization, orgId, actor: { userId: someoneElse } });

      // Action
      await membershipStore.recordUserLogin({ userId: user, orgId, authMethod: "okta-saml", at: new Date() });

      // Assert
      const byOrg = new Map((await membershipStore.listUserOrgMemberships(user)).map((m) => [m.orgId, m]));
      expect(byOrg.get(orgId)?.lastLoginAuthMethod).toBe("okta-saml");
      expect(byOrg.get(otherOrg)?.lastLoginAuthMethod).toBeNull();
      const [other] = await membershipStore.listUserOrgMemberships(someoneElse);
      expect(other.lastLoginAuthMethod).toBeNull();
    });
  });

  describe(`MembershipStore.recordIdentityLogin contract (${name})`, () => {
    test("should stamp only the identity's own org membership when it is not project-managed", async () => {
      // Setup
      const { seed, membershipStore, orgId, projectId, orgScope, projectScope, newIdentity } = await arrange();
      const [identity, someoneElse] = [await newIdentity(orgId), await newIdentity(orgId)];
      await seed.membership({ scope: AccessScope.Organization, orgId, actor: { identityId: identity } });
      await seed.membership({ scope: AccessScope.Project, orgId, projectId, actor: { identityId: identity } });
      await seed.membership({ scope: AccessScope.Organization, orgId, actor: { identityId: someoneElse } });
      const at = new Date();

      // Action
      await membershipStore.recordIdentityLogin({ identityId: identity, orgId, authMethod: "universal-auth", at });

      // Assert
      const [orgRow] = await membershipStore.findByActors(orgScope, [Actor.identity(identity)]);
      const [projectRow] = await membershipStore.findByActors(projectScope, [Actor.identity(identity)]);
      const [otherRow] = await membershipStore.findByActors(orgScope, [Actor.identity(someoneElse)]);
      expect(orgRow.toJSON()).toMatchObject({ lastLoginAuthMethod: "universal-auth", lastLoginTime: at });
      expect(projectRow.toJSON().lastLoginAuthMethod ?? null).toBeNull();
      expect(otherRow.toJSON().lastLoginAuthMethod ?? null).toBeNull();
    });

    test("should stamp the project membership of a project-managed identity", async () => {
      // Setup
      const { seed, membershipStore, orgId, projectId, orgScope, projectScope, newIdentity } = await arrange();
      const identity = await newIdentity(orgId);
      await seed.membership({ scope: AccessScope.Organization, orgId, actor: { identityId: identity } });
      await seed.membership({ scope: AccessScope.Project, orgId, projectId, actor: { identityId: identity } });

      // Action
      await membershipStore.recordIdentityLogin({
        identityId: identity,
        orgId,
        projectId,
        authMethod: "aws-auth",
        at: new Date()
      });

      // Assert
      const [projectRow] = await membershipStore.findByActors(projectScope, [Actor.identity(identity)]);
      const [orgRow] = await membershipStore.findByActors(orgScope, [Actor.identity(identity)]);
      expect(projectRow.toJSON().lastLoginAuthMethod).toBe("aws-auth");
      expect(orgRow.toJSON().lastLoginAuthMethod ?? null).toBeNull();
    });
  });

  describe(`MembershipStore.acceptUserInvitation contract (${name})`, () => {
    test("should accept an invited membership and leave another status alone when only invited ones are asked for", async () => {
      // Setup
      const { seed, membershipStore, orgId, orgScope, newUser } = await arrange();
      const [invited, pending] = [await newUser(), await newUser()];
      await seed.membership({
        scope: AccessScope.Organization,
        orgId,
        actor: { userId: invited },
        status: OrgMembershipStatus.Invited
      });
      await seed.membership({ scope: AccessScope.Organization, orgId, actor: { userId: pending }, status: "pending" });

      // Action
      await membershipStore.acceptUserInvitation({ userId: invited, orgId, onlyIfInvited: true });
      await membershipStore.acceptUserInvitation({ userId: pending, orgId, onlyIfInvited: true });

      // Assert
      const [accepted] = await membershipStore.findByActors(orgScope, [Actor.user(invited)]);
      const [untouched] = await membershipStore.findByActors(orgScope, [Actor.user(pending)]);
      expect(accepted.status).toBe(OrgMembershipStatus.Accepted);
      expect(untouched.status).toBe("pending");
    });

    test("should accept whatever the status when not only invited ones are asked for", async () => {
      // Setup
      const { seed, membershipStore, orgId, orgScope, newUser } = await arrange();
      const user = await newUser();
      await seed.membership({ scope: AccessScope.Organization, orgId, actor: { userId: user }, status: "pending" });

      // Action
      await membershipStore.acceptUserInvitation({ userId: user, orgId, onlyIfInvited: false });

      // Assert
      const [accepted] = await membershipStore.findByActors(orgScope, [Actor.user(user)]);
      expect(accepted.status).toBe(OrgMembershipStatus.Accepted);
    });
  });

  describe(`MembershipStore.listInvitationsDue contract (${name})`, () => {
    test("should list invitations never reminded and sent between a week and 360 days ago, or reminded over a week ago and sent within 30 days", async () => {
      // Setup
      const { seed, membershipStore, orgId, newUser } = await arrange();
      const day = 24 * 60 * 60 * 1000;
      const now = new Date();
      const ago = (days: number) => new Date(now.getTime() - days * day);
      const invite = async (createdAt: Date, lastInvitedAt?: Date, status: string = OrgMembershipStatus.Invited) => {
        const userId = await newUser();
        const { id } = await seed.membership({
          scope: AccessScope.Organization,
          orgId,
          actor: { userId },
          status,
          inviteEmail: `${userId}@invite.test`,
          createdAt,
          lastInvitedAt
        });
        return { id, userId };
      };
      const neverReminded = await invite(ago(10));
      await invite(ago(2));
      await invite(ago(400));
      const remindedLongAgo = await invite(ago(20), ago(8));
      await invite(ago(20), ago(2));
      await invite(ago(40), ago(8));
      await invite(ago(10), undefined, OrgMembershipStatus.Accepted);

      // Action
      const due = (await membershipStore.listInvitationsDue(now)).filter((row) => row.orgId === orgId);

      // Assert
      expect(due.map((row) => row.membershipId).sort()).toEqual([neverReminded.id, remindedLongAgo.id].sort());
      expect(due.find((row) => row.membershipId === neverReminded.id)).toEqual({
        membershipId: neverReminded.id,
        orgId,
        userId: neverReminded.userId,
        inviteEmail: `${neverReminded.userId}@invite.test`
      });
    });
  });

  describe(`MembershipStore.markInvited contract (${name})`, () => {
    test("should stamp lastInvitedAt on the user org memberships named and leave others alone", async () => {
      // Setup
      const { seed, membershipStore, orgId, newUser } = await arrange();
      const day = 24 * 60 * 60 * 1000;
      const now = new Date();
      const [first, second] = [await newUser(), await newUser()];
      const created = new Date(now.getTime() - 10 * day);
      const named = await seed.membership({
        scope: AccessScope.Organization,
        orgId,
        actor: { userId: first },
        status: OrgMembershipStatus.Invited,
        createdAt: created
      });
      const other = await seed.membership({
        scope: AccessScope.Organization,
        orgId,
        actor: { userId: second },
        status: OrgMembershipStatus.Invited,
        createdAt: created
      });

      // Action
      await membershipStore.markInvited({ membershipIds: [named.id], at: now });

      // Assert
      const due = (await membershipStore.listInvitationsDue(now)).filter((row) => row.orgId === orgId);
      expect(due.map((row) => row.membershipId)).toEqual([other.id]);
    });
  });

  describe(`MembershipStore.findActorsWithOrgAccess contract (${name})`, () => {
    test("should count any org row, direct or through a group, whatever its status", async () => {
      // Setup
      const { seed, membershipStore, orgId, newUser } = await arrange();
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
      const { userIds } = await membershipStore.findActorsWithOrgAccess({
        orgId,
        userIds: [deactivated, viaInactiveGroup, outsider],
        identityIds: []
      });

      // Assert
      expect([...userIds].sort()).toEqual([deactivated, viaInactiveGroup].sort());
    });
  });

  describe(`MembershipStore.listUserOrgMemberships contract (${name})`, () => {
    test("should list the user's own org-scope memberships of any status, with the sign-in history", async () => {
      // Setup
      const { seed, membershipStore, newOrg, newProject, newUser } = await arrange();
      const [rootOrg, otherOrg] = [await newOrg(), await newOrg()];
      const [user, someoneElse] = [await newUser(), await newUser()];
      const projectId = await newProject(rootOrg);
      const lastSeen = new Date("2026-01-02T00:00:00.000Z");
      await seed.membership({
        scope: AccessScope.Organization,
        orgId: rootOrg,
        actor: { userId: user },
        lastLoginAuthMethod: "google",
        updatedAt: lastSeen
      });
      await seed.membership({
        scope: AccessScope.Organization,
        orgId: otherOrg,
        actor: { userId: user },
        isActive: false,
        status: OrgMembershipStatus.Invited
      });
      await seed.membership({ scope: AccessScope.Project, orgId: rootOrg, projectId, actor: { userId: user } });
      await seed.membership({ scope: AccessScope.Organization, orgId: rootOrg, actor: { userId: someoneElse } });
      const group = await seed.group({ orgId: otherOrg });
      await seed.groupMember({ groupId: group.id, userId: user });
      await seed.membership({ scope: AccessScope.Organization, orgId: otherOrg, actor: { groupId: group.id } });

      // Action
      const memberships = await membershipStore.listUserOrgMemberships(user);

      // Assert
      const byOrg = new Map(memberships.map((membership) => [membership.orgId, membership]));
      expect(memberships).toHaveLength(2);
      expect(byOrg.get(rootOrg)?.lastLoginAuthMethod).toBe("google");
      expect(byOrg.get(rootOrg)?.updatedAt.getTime()).toBe(lastSeen.getTime());
      expect(byOrg.get(otherOrg)?.lastLoginAuthMethod).toBeNull();
      expect(byOrg.get(rootOrg)).toMatchObject({ isActive: true });
      expect(byOrg.get(otherOrg)).toMatchObject({ status: OrgMembershipStatus.Invited, isActive: false });
      expect(await membershipStore.listUserOrgMemberships(await newUser())).toEqual([]);
    });
  });

  describe(`MembershipStore.pageReachableProjects contract (${name})`, () => {
    test("should page the live projects reached directly or through a group, by name, with the total", async () => {
      // Setup
      const { seed, membershipStore, newOrg, newProject, newUser } = await arrange();
      const orgId = await newOrg();
      const [user, someoneElse] = [await newUser(), await newUser()];
      const group = await seed.group({ orgId });
      await seed.groupMember({ groupId: group.id, userId: user });
      const charlie = await newProject(orgId, { name: "charlie" });
      const alpha = await newProject(orgId, { name: "Alpha" });
      const bravo = await newProject(orgId, { name: "bravo" });
      const deleted = await newProject(orgId, { name: "aaa", deleteAfter: new Date(Date.now() + 86_400_000) });
      const theirs = await newProject(orgId, { name: "abc" });
      await seed.membership({ scope: AccessScope.Project, orgId, projectId: charlie, actor: { userId: user } });
      await seed.membership({ scope: AccessScope.Project, orgId, projectId: alpha, actor: { groupId: group.id } });
      await seed.membership({ scope: AccessScope.Project, orgId, projectId: bravo, actor: { userId: user } });
      await seed.membership({ scope: AccessScope.Project, orgId, projectId: deleted, actor: { userId: user } });
      await seed.membership({ scope: AccessScope.Project, orgId, projectId: theirs, actor: { userId: someoneElse } });
      const actor = Actor.user(user);

      // Action
      const all = await membershipStore.pageReachableProjects({ actor, orgIds: [orgId] });
      const second = await membershipStore.pageReachableProjects({ actor, orgIds: [orgId], limit: 1, offset: 1 });
      const pastEnd = await membershipStore.pageReachableProjects({ actor, orgIds: [orgId], limit: 5, offset: 10 });

      // Assert
      expect(all).toEqual({ projectIds: [alpha, bravo, charlie], totalCount: 3 });
      expect(second).toEqual({ projectIds: [bravo], totalCount: 3 });
      expect(pastEnd).toEqual({ projectIds: [], totalCount: 3 });
    });

    test("should keep to the given orgs and type, and follow an identity's own groups", async () => {
      // Setup
      const { seed, membershipStore, newOrg, newProject, newIdentity } = await arrange();
      const [orgId, otherOrg] = [await newOrg(), await newOrg()];
      const identity = await newIdentity(orgId);
      const group = await seed.group({ orgId });
      await seed.groupMember({ groupId: group.id, identityId: identity });
      const secrets = await newProject(orgId, { name: "secrets" });
      const kms = await newProject(orgId, { name: "kms", type: ProjectType.KMS });
      const elsewhere = await newProject(otherOrg, { name: "elsewhere" });
      await seed.membership({ scope: AccessScope.Project, orgId, projectId: secrets, actor: { groupId: group.id } });
      await seed.membership({ scope: AccessScope.Project, orgId, projectId: kms, actor: { identityId: identity } });
      await seed.membership({
        scope: AccessScope.Project,
        orgId: otherOrg,
        projectId: elsewhere,
        actor: { identityId: identity }
      });
      const actor = Actor.identity(identity);

      // Action
      const inOrg = await membershipStore.pageReachableProjects({ actor, orgIds: [orgId] });
      const kmsOnly = await membershipStore.pageReachableProjects({ actor, orgIds: [orgId], type: ProjectType.KMS });
      const none = await membershipStore.pageReachableProjects({ actor, orgIds: [] });

      // Assert
      expect(inOrg.projectIds).toEqual([kms, secrets]);
      expect(kmsOnly).toEqual({ projectIds: [kms], totalCount: 1 });
      expect(none).toEqual({ projectIds: [], totalCount: 0 });
    });
  });

  describe(`MembershipStore.findOrgMembershipsReaching contract (${name})`, () => {
    test("should let a direct row decide, and a group row only where there is none", async () => {
      // Setup
      const { seed, membershipStore, newOrg, newUser } = await arrange();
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
      const actor = Actor.user(user);
      const memberships = await membershipStore.findOrgMembershipsReaching({
        actor,
        orgIds: [active, deactivated, viaGroup, inactiveGroup]
      });
      const orgs = Membership.activeOrgIds(memberships, actor);

      // Assert
      expect([...orgs].sort()).toEqual([active, viaGroup].sort());
    });
  });

  describe(`MembershipStore.findEffectiveOrgMembership contract (${name})`, () => {
    test("should find nothing for an actor id that is not a UUID", async () => {
      // Setup
      const { membershipStore, newOrg } = await arrange();
      const orgId = await newOrg();

      // Action
      const found = await membershipStore.findEffectiveOrgMembership({ actor: Actor.identity("not-a-uuid"), orgId });

      // Assert
      expect(found).toBeNull();
    });

    test("should prefer the actor's own row, even inactive, over a group's", async () => {
      // Setup
      const { seed, membershipStore, newOrg, newUser } = await arrange();
      const user = await newUser();
      const orgId = await newOrg();
      const own = await seed.membership({
        scope: AccessScope.Organization,
        orgId,
        actor: { userId: user },
        isActive: false
      });
      const group = await seed.group({ orgId });
      await seed.groupMember({ groupId: group.id, userId: user });
      await seed.membership({ scope: AccessScope.Organization, orgId, actor: { groupId: group.id } });

      // Action
      const found = await membershipStore.findEffectiveOrgMembership({ actor: Actor.user(user), orgId });

      // Assert
      expect(found).toEqual({ id: own.id, isActive: false, status: null });
    });

    test("should fall back to a group's row, and find nothing for a stranger", async () => {
      // Setup
      const { seed, membershipStore, newOrg, newUser } = await arrange();
      const [user, stranger] = await Promise.all([newUser(), newUser()]);
      const orgId = await newOrg();
      const group = await seed.group({ orgId });
      await seed.groupMember({ groupId: group.id, userId: user });
      const viaGroup = await seed.membership({ scope: AccessScope.Organization, orgId, actor: { groupId: group.id } });

      // Action
      const found = await membershipStore.findEffectiveOrgMembership({ actor: Actor.user(user), orgId });
      const none = await membershipStore.findEffectiveOrgMembership({ actor: Actor.user(stranger), orgId });

      // Assert
      expect(found).toEqual({ id: viaGroup.id, isActive: true, status: null });
      expect(none).toBeNull();
    });

    test("should skip an invited row unless any status is asked for", async () => {
      // Setup
      const { seed, membershipStore, newOrg, newUser } = await arrange();
      const user = await newUser();
      const orgId = await newOrg();
      const invited = await seed.membership({
        scope: AccessScope.Organization,
        orgId,
        actor: { userId: user },
        status: OrgMembershipStatus.Invited
      });

      // Action
      const accepted = await membershipStore.findEffectiveOrgMembership({ actor: Actor.user(user), orgId });
      const any = await membershipStore.findEffectiveOrgMembership({
        actor: Actor.user(user),
        orgId,
        anyStatus: true
      });

      // Assert
      expect(accepted).toBeNull();
      expect(any).toEqual({ id: invited.id, isActive: true, status: OrgMembershipStatus.Invited });
    });
  });

  describe(`MembershipStore group memberships contract (${name})`, () => {
    test("should find a group's membership with the group's name and its roles", async () => {
      // Setup
      const { seed, membershipStore, orgId } = await arrange();
      const scope = { scope: AccessScope.Organization as const, orgId };
      const group = await seed.group({ orgId, name: "platform", slug: `platform-${randomUUID()}` });
      const membership = await seed.membership({
        scope: AccessScope.Organization,
        orgId,
        actor: { groupId: group.id },
        roles: [{ role: OrgMembershipRole.Member }, { role: OrgMembershipRole.Admin }]
      });

      // Action
      const found = await membershipStore.findGroupMembership(scope, group.id);

      // Assert
      expect(found?.id).toBe(membership.id);
      expect(found?.group).toEqual({ id: group.id, name: "platform", slug: group.slug, orgId: group.orgId });
      expect(found?.roles.map((role) => role.role).sort()).toEqual([OrgMembershipRole.Admin, OrgMembershipRole.Member]);
    });

    test("should not find a group's membership in another org", async () => {
      // Setup
      const { seed, membershipStore, orgId, newOrg } = await arrange();
      const group = await seed.group({ orgId, name: "platform", slug: `platform-${randomUUID()}` });
      await seed.membership({
        scope: AccessScope.Organization,
        orgId,
        actor: { groupId: group.id },
        roles: [{ role: OrgMembershipRole.Member }]
      });
      const otherOrgId = await newOrg();

      // Action
      const found = await membershipStore.findGroupMembership(
        { scope: AccessScope.Organization, orgId: otherOrgId },
        group.id
      );

      // Assert
      expect(found).toBeNull();
    });

    test("should not list a group's project membership among the org's", async () => {
      // Setup
      const { seed, membershipStore, orgId, projectId } = await arrange();
      const group = await seed.group({ orgId });
      await seed.membership({ scope: AccessScope.Project, orgId, projectId, actor: { groupId: group.id } });

      // Action
      const listed = await membershipStore.listGroupMemberships({ scope: AccessScope.Organization, orgId }, {});

      // Assert
      expect(listed).toEqual({ memberships: [], totalCount: 0 });
    });

    test("should filter group memberships by name and role and count every match beyond the page", async () => {
      // Setup
      const { seed, membershipStore, orgId } = await arrange();
      const link = async (groupName: string, roles: { role: string }[]) => {
        const group = await seed.group({ orgId, name: groupName, slug: `${groupName}-${randomUUID()}` });
        await seed.membership({ scope: AccessScope.Organization, orgId, actor: { groupId: group.id }, roles });
      };
      await link("alpha-admins", [{ role: OrgMembershipRole.Admin }]);
      await link("alpha-members", [{ role: OrgMembershipRole.Member }]);
      await link("alpha-more-admins", [{ role: OrgMembershipRole.Admin }]);
      await link("beta-admins", [{ role: OrgMembershipRole.Admin }]);

      // Action
      const listed = await membershipStore.listGroupMemberships(
        { scope: AccessScope.Organization, orgId },
        { search: "ALPHA", roles: [OrgMembershipRole.Admin], limit: 1 }
      );

      // Assert
      expect(listed.totalCount).toBe(2);
      expect(listed.memberships.map((membership) => membership.group.name)).toEqual(["alpha-admins"]);
    });

    test("should order group memberships by name descending and page with an offset", async () => {
      // Setup
      const { seed, membershipStore, orgId } = await arrange();
      const link = async (groupName: string) => {
        const group = await seed.group({ orgId, name: groupName, slug: `${groupName}-${randomUUID()}` });
        await seed.membership({
          scope: AccessScope.Organization,
          orgId,
          actor: { groupId: group.id },
          roles: [{ role: OrgMembershipRole.Member }]
        });
      };
      await link("a-group");
      await link("b-group");
      await link("c-group");

      // Action
      const listed = await membershipStore.listGroupMemberships(
        { scope: AccessScope.Organization, orgId },
        { orderBy: GroupMembershipOrderBy.Name, orderDirection: OrderByDirection.DESC, offset: 1, limit: 2 }
      );

      // Assert
      expect(listed.memberships.map((membership) => membership.group.name)).toEqual(["b-group", "a-group"]);
      expect(listed.totalCount).toBe(3);
    });

    test("should return every role of a listed group even when filtering by one of them", async () => {
      // Setup
      const { seed, membershipStore, orgId } = await arrange();
      const group = await seed.group({ orgId, name: "mixed", slug: `mixed-${randomUUID()}` });
      await seed.membership({
        scope: AccessScope.Organization,
        orgId,
        actor: { groupId: group.id },
        roles: [{ role: OrgMembershipRole.Admin }, { role: OrgMembershipRole.Member }]
      });

      // Action
      const listed = await membershipStore.listGroupMemberships(
        { scope: AccessScope.Organization, orgId },
        { roles: [OrgMembershipRole.Admin] }
      );

      // Assert
      expect(listed.memberships[0].roles.map((role) => role.role).sort()).toEqual([
        OrgMembershipRole.Admin,
        OrgMembershipRole.Member
      ]);
    });
  });

  describe(`MembershipStore.listOrgMembershipsReaching contract (${name})`, () => {
    test("should list the actor's own org rows and its groups' of any status, with their stored roles", async () => {
      // Setup
      const { seed, membershipStore, newOrg, newProject, newUser } = await arrange();
      const [own, viaPendingGroup, strangersGroup] = [await newOrg(), await newOrg(), await newOrg()];
      const [user, someoneElse] = [await newUser(), await newUser()];
      const customRole = await seed.role({ owner: { orgId: own }, slug: `role-${randomUUID()}` });
      await seed.membership({
        scope: AccessScope.Organization,
        orgId: own,
        actor: { userId: user },
        status: OrgMembershipStatus.Invited,
        isActive: false,
        roles: [{ role: OrgMembershipRole.Admin }, { role: "custom", customRoleId: customRole.id }]
      });
      await seed.membership({
        scope: AccessScope.Project,
        orgId: own,
        projectId: await newProject(own),
        actor: { userId: user }
      });
      const pendingGroup = await seed.group({ orgId: viaPendingGroup });
      await seed.groupMember({ groupId: pendingGroup.id, userId: user, isPending: true });
      await seed.membership({
        scope: AccessScope.Organization,
        orgId: viaPendingGroup,
        actor: { groupId: pendingGroup.id }
      });
      const otherGroup = await seed.group({ orgId: strangersGroup });
      await seed.groupMember({ groupId: otherGroup.id, userId: someoneElse });
      await seed.membership({
        scope: AccessScope.Organization,
        orgId: strangersGroup,
        actor: { groupId: otherGroup.id }
      });

      // Action
      const memberships = await membershipStore.listOrgMembershipsReaching(Actor.user(user));

      // Assert
      const byOrg = new Map(memberships.map((membership) => [membership.orgId, membership]));
      expect([...byOrg.keys()].sort()).toEqual([own, viaPendingGroup].sort());
      expect(byOrg.get(own)).toMatchObject({ viaGroupId: null, status: OrgMembershipStatus.Invited, isActive: false });
      expect([...(byOrg.get(own)?.roles ?? [])].sort()).toEqual([OrgMembershipRole.Admin, "custom"].sort());
      expect(byOrg.get(own)?.createdAt).toBeInstanceOf(Date);
      expect(byOrg.get(viaPendingGroup)).toMatchObject({
        viaGroupId: pendingGroup.id,
        roles: [OrgMembershipRole.Member]
      });
    });

    test("should follow an identity's own groups", async () => {
      // Setup
      const { seed, membershipStore, orgId, newIdentity } = await arrange();
      const identity = await newIdentity(orgId);
      const group = await seed.group({ orgId });
      await seed.groupMember({ groupId: group.id, identityId: identity });
      await seed.membership({ scope: AccessScope.Organization, orgId, actor: { groupId: group.id } });

      // Action
      const memberships = await membershipStore.listOrgMembershipsReaching(Actor.identity(identity));

      // Assert
      expect(memberships.map((membership) => [membership.orgId, membership.viaGroupId])).toEqual([[orgId, group.id]]);
    });
  });

  describe(`MembershipStore.pageSignInUserIds contract (${name})`, () => {
    test("should list other users with an active, not invited org row of their own or a group's in the orgs", async () => {
      // Setup
      const { seed, membershipStore, newOrg, newUser, newIdentity } = await arrange();
      const [root, sub, elsewhere] = [await newOrg(), await newOrg(), await newOrg()];
      const [self, direct, inSub, pendingGroupMember, invited, inactive, viaInvitedGroup, outside] = await Promise.all(
        Array.from({ length: 8 }, () => newUser())
      );
      const membership = (orgId: string, actor: { userId: string } | { groupId: string }, extra = {}) =>
        seed.membership({ scope: AccessScope.Organization, orgId, actor, ...extra });
      await membership(root, { userId: self });
      await membership(root, { userId: direct });
      await membership(sub, { userId: inSub });
      await membership(root, { userId: invited }, { status: OrgMembershipStatus.Invited });
      await membership(root, { userId: inactive }, { isActive: false });
      await membership(elsewhere, { userId: outside });
      await seed.membership({
        scope: AccessScope.Organization,
        orgId: root,
        actor: { identityId: await newIdentity(root) }
      });
      const group = await seed.group({ orgId: root });
      await seed.groupMember({ groupId: group.id, userId: pendingGroupMember, isPending: true });
      await seed.groupMember({ groupId: group.id, userId: self });
      await membership(root, { groupId: group.id });
      const invitedGroup = await seed.group({ orgId: root });
      await seed.groupMember({ groupId: invitedGroup.id, userId: viaInvitedGroup });
      await membership(root, { groupId: invitedGroup.id }, { status: OrgMembershipStatus.Invited });

      // Action
      const userIds = await membershipStore.pageSignInUserIds({ orgIds: [root, sub], excludeUserId: self, limit: 50 });

      // Assert
      expect(userIds).toEqual([direct, inSub, pendingGroupMember].sort());
    });

    test("should page distinct ids in ascending order after the cursor", async () => {
      // Setup
      const { seed, membershipStore, orgId, newUser } = await arrange();
      const [self, ...others] = await Promise.all(Array.from({ length: 4 }, () => newUser()));
      const sorted = [...others].sort();
      const group = await seed.group({ orgId });
      await seed.membership({ scope: AccessScope.Organization, orgId, actor: { groupId: group.id } });
      for (const userId of others) {
        // eslint-disable-next-line no-await-in-loop
        await seed.membership({ scope: AccessScope.Organization, orgId, actor: { userId } });
        // eslint-disable-next-line no-await-in-loop
        await seed.groupMember({ groupId: group.id, userId });
      }

      // Action
      const first = await membershipStore.pageSignInUserIds({ orgIds: [orgId], excludeUserId: self, limit: 2 });
      const rest = await membershipStore.pageSignInUserIds({
        orgIds: [orgId],
        excludeUserId: self,
        afterUserId: first[first.length - 1],
        limit: 2
      });

      // Assert
      expect(first).toEqual(sorted.slice(0, 2));
      expect(rest).toEqual(sorted.slice(2));
    });
  });

  describe(`MembershipStore.listOrgsWhereUserIsLastRoleHolder contract (${name})`, () => {
    const admin = OrgMembershipRole.Admin;

    test("should list orgs where no other user's active org row holds the role permanently, whatever its status", async () => {
      // Setup
      const { seed, membershipStore, newOrg, newUser, newIdentity } = await arrange();
      const user = await newUser();
      const orgs = await Promise.all(Array.from({ length: 7 }, () => newOrg()));
      const [sole, withAdmin, withInvitedAdmin, withInactiveAdmin, withTemporaryAdmin, withIdentityAdmin, withGroup] =
        orgs;
      const holds = (
        orgId: string,
        actor: { userId: string } | { identityId: string } | { groupId: string },
        extra: Partial<Parameters<typeof seed.membership>[0]> = {}
      ) => seed.membership({ scope: AccessScope.Organization, orgId, actor, roles: [{ role: admin }], ...extra });
      for (const orgId of orgs) {
        // eslint-disable-next-line no-await-in-loop
        await holds(orgId, { userId: user });
      }
      await holds(withAdmin, { userId: await newUser() });
      await holds(withInvitedAdmin, { userId: await newUser() }, { status: OrgMembershipStatus.Invited });
      await holds(withInactiveAdmin, { userId: await newUser() }, { isActive: false });
      await holds(
        withTemporaryAdmin,
        { userId: await newUser() },
        { roles: [{ role: admin, temporaryAccessEndTime: new Date(FUTURE()) }] }
      );
      await holds(withIdentityAdmin, { identityId: await newIdentity(withIdentityAdmin) });
      await holds(withGroup, { groupId: (await seed.group({ orgId: withGroup })).id });

      // Action
      const orgIds = await membershipStore.listOrgsWhereUserIsLastRoleHolder({ userId: user, role: admin });

      // Assert
      expect(orgIds.sort()).toEqual([sole, withInactiveAdmin, withTemporaryAdmin, withIdentityAdmin, withGroup].sort());
    });

    test("should not list an org where the user's own row is invited, inactive, temporary or another role", async () => {
      // Setup
      const { seed, membershipStore, newOrg, newUser } = await arrange();
      const user = await newUser();
      const own = async (extra: Partial<Parameters<typeof seed.membership>[0]>) =>
        seed.membership({
          scope: AccessScope.Organization,
          orgId: await newOrg(),
          actor: { userId: user },
          roles: [{ role: admin }],
          ...extra
        });
      await own({ status: OrgMembershipStatus.Invited });
      await own({ isActive: false });
      await own({ roles: [{ role: admin, temporaryAccessEndTime: new Date(FUTURE()) }] });
      await own({ roles: [{ role: OrgMembershipRole.Member }] });

      // Action
      const orgIds = await membershipStore.listOrgsWhereUserIsLastRoleHolder({ userId: user, role: admin });

      // Assert
      expect(orgIds).toEqual([]);
    });
  });

  describe(`MembershipStore.listUserRoleAssignmentsInOrgs contract (${name})`, () => {
    const admin = OrgMembershipRole.Admin;

    test("should list each assignment of the role on users' own org rows that are set and not invited", async () => {
      // Setup
      const { seed, membershipStore, newOrg, newUser, newIdentity } = await arrange();
      const [org, otherOrg, elsewhere] = [await newOrg(), await newOrg(), await newOrg()];
      const [accepted, inactive, temporary, twice, inOtherOrg] = await Promise.all(
        Array.from({ length: 5 }, () => newUser())
      );
      const [invited, unset, member, outside, inGroup] = await Promise.all(Array.from({ length: 5 }, () => newUser()));
      const holds = (
        orgId: string,
        actor: { userId: string } | { identityId: string } | { groupId: string },
        extra: Partial<Parameters<typeof seed.membership>[0]> = {}
      ) =>
        seed.membership({
          scope: AccessScope.Organization,
          orgId,
          actor,
          status: OrgMembershipStatus.Accepted,
          roles: [{ role: admin }],
          ...extra
        });
      await holds(org, { userId: accepted });
      await holds(org, { userId: inactive }, { isActive: false });
      await holds(org, { userId: temporary }, { roles: [{ role: admin, temporaryAccessEndTime: new Date(0) }] });
      await holds(
        org,
        { userId: twice },
        { roles: [{ role: admin }, { role: admin, temporaryAccessEndTime: new Date(FUTURE()) }] }
      );
      await holds(otherOrg, { userId: inOtherOrg });
      await holds(org, { userId: invited }, { status: OrgMembershipStatus.Invited });
      await holds(org, { userId: unset }, { status: undefined });
      await holds(org, { userId: member }, { roles: [{ role: OrgMembershipRole.Member }] });
      await holds(elsewhere, { userId: outside });
      await holds(org, { identityId: await newIdentity(org) });
      const group = await seed.group({ orgId: org });
      await seed.groupMember({ groupId: group.id, userId: inGroup });
      await holds(org, { groupId: group.id });

      // Action
      const assignees = await membershipStore.listUserRoleAssignmentsInOrgs({ orgIds: [org, otherOrg], role: admin });

      // Assert
      const sort = (entries: { orgId: string; userId: string }[]) =>
        [...entries].sort((a, b) => `${a.orgId}${a.userId}`.localeCompare(`${b.orgId}${b.userId}`));
      expect(sort(assignees)).toEqual(
        sort([
          { orgId: org, userId: accepted },
          { orgId: org, userId: inactive },
          { orgId: org, userId: temporary },
          { orgId: org, userId: twice },
          { orgId: org, userId: twice },
          { orgId: otherOrg, userId: inOtherOrg }
        ])
      );
      expect(await membershipStore.listUserRoleAssignmentsInOrgs({ orgIds: [], role: admin })).toEqual([]);
    });
  });

  describe(`MembershipStore.listUserMemberIdsHoldingRole contract (${name})`, () => {
    test("should list users whose own org row holds a role, in any status, active or not", async () => {
      // Setup
      const { seed, membershipStore, orgId, newOrg, newProject, newUser, newIdentity } = await arrange();
      const accepted = await newUser();
      const invited = await newUser();
      const inactive = await newUser();
      const expired = await newUser();
      const roleless = await newUser();
      const inProjectOnly = await newUser();
      const inOtherOrg = await newUser();
      const org = (input: Omit<Parameters<typeof seed.membership>[0], "scope" | "orgId">) =>
        seed.membership({ scope: AccessScope.Organization, orgId, ...input });
      await org({ actor: { userId: accepted }, status: OrgMembershipStatus.Accepted });
      await org({ actor: { userId: invited }, status: OrgMembershipStatus.Invited });
      await org({ actor: { userId: inactive }, isActive: false });
      await org({ actor: { userId: expired }, roles: [{ role: "admin", temporaryAccessEndTime: PAST() }] });
      await org({ actor: { userId: roleless }, roles: [] });
      await org({ actor: { identityId: await newIdentity(orgId) } });
      await seed.membership({
        scope: AccessScope.Project,
        orgId,
        projectId: await newProject(orgId),
        actor: { userId: inProjectOnly }
      });
      await seed.membership({ scope: AccessScope.Organization, orgId: await newOrg(), actor: { userId: inOtherOrg } });

      // Action
      const userIds = await membershipStore.listUserMemberIdsHoldingRole({ orgId });

      // Assert
      expect([...userIds].sort()).toEqual([accepted, invited, inactive, expired].sort());
    });
  });

  describe(`MembershipStore accepted user members contract (${name})`, () => {
    test("should count and page users whose own org row is accepted and active", async () => {
      // Setup
      const { seed, membershipStore, orgId, newOrg, newUser, newIdentity } = await arrange();
      const accepted = [await newUser(), await newUser(), await newUser()];
      const sorted = [...accepted].sort();
      const memberships: Parameters<typeof seed.membership>[0][] = [
        ...accepted.map((userId) => ({ userId })).map((actor) => ({ actor })),
        { actor: { userId: await newUser() }, status: OrgMembershipStatus.Invited },
        { actor: { userId: await newUser() }, isActive: false },
        { actor: { identityId: await newIdentity(orgId) } },
        { actor: { userId: await newUser() }, orgId: await newOrg() }
      ].map((input) => ({ scope: AccessScope.Organization, orgId, status: OrgMembershipStatus.Accepted, ...input }));
      for (const input of memberships) {
        // eslint-disable-next-line no-await-in-loop
        await seed.membership(input);
      }

      // Action
      const count = await membershipStore.countAcceptedUserMembers(orgId);
      const first = await membershipStore.pageAcceptedUserMemberIds({ orgId, limit: 2 });
      const rest = await membershipStore.pageAcceptedUserMemberIds({ orgId, afterUserId: first[1], limit: 2 });

      // Assert
      expect(count).toBe(3);
      expect(first).toEqual(sorted.slice(0, 2));
      expect(rest).toEqual(sorted.slice(2));
    });
  });

  describe(`MembershipStore.countAcceptedUserOrgs contract (${name})`, () => {
    test("should count the listed orgs where the user's own org row is accepted and active", async () => {
      // Setup
      const { seed, membershipStore, newOrg, newUser } = await arrange();
      const user = await newUser();
      const [kept, invited, inactive, unlisted] = [await newOrg(), await newOrg(), await newOrg(), await newOrg()];
      const join = (orgId: string, extra: Partial<Parameters<typeof seed.membership>[0]> = {}) =>
        seed.membership({
          scope: AccessScope.Organization,
          orgId,
          actor: { userId: user },
          status: OrgMembershipStatus.Accepted,
          ...extra
        });
      await join(kept);
      await join(invited, { status: OrgMembershipStatus.Invited });
      await join(inactive, { isActive: false });
      await join(unlisted);

      // Action
      const count = await membershipStore.countAcceptedUserOrgs({ userId: user, orgIds: [kept, invited, inactive] });

      // Assert
      expect(count).toBe(1);
    });
  });

  describe(`MembershipStore.findPrincipalsInScopes contract (${name})`, () => {
    const accepted = { status: OrgMembershipStatus.Accepted };

    test("should keep only users whose own org row is active and accepted at the org scope", async () => {
      // Setup
      const { seed, membershipStore, orgId, newOrg, newUser } = await arrange();
      const [active, deactivated, invited, unset, groupOnly, elsewhere, none] = await Promise.all(
        Array.from({ length: 7 }, () => newUser())
      );
      await seed.membership({ scope: AccessScope.Organization, orgId, actor: { userId: active }, ...accepted });
      await seed.membership({
        scope: AccessScope.Organization,
        orgId,
        actor: { userId: deactivated },
        isActive: false,
        ...accepted
      });
      await seed.membership({
        scope: AccessScope.Organization,
        orgId,
        actor: { userId: invited },
        status: OrgMembershipStatus.Invited
      });
      await seed.membership({ scope: AccessScope.Organization, orgId, actor: { userId: unset } });
      const group = await seed.group({ orgId });
      await seed.membership({ scope: AccessScope.Organization, orgId, actor: { groupId: group.id } });
      await seed.groupMember({ groupId: group.id, userId: groupOnly });
      await seed.membership({
        scope: AccessScope.Organization,
        orgId: await newOrg(),
        actor: { userId: elsewhere },
        ...accepted
      });

      // Action
      const [reach] = await membershipStore.findPrincipalsInScopes([
        {
          orgId,
          projectId: null,
          userIds: [active, deactivated, invited, unset, groupOnly, elsewhere, none],
          groupIds: []
        }
      ]);

      // Assert
      expect(reach.orgId).toBe(orgId);
      expect(reach.projectId).toBeNull();
      expect([...reach.userIds]).toEqual([active]);
      expect(reach.groupIds).toEqual(new Set());
    });

    test("should keep a project user reaching it directly or through any group they are in, pending included", async () => {
      // Setup
      const { seed, membershipStore, orgId, projectId, newUser } = await arrange();
      const [direct, viaGroup, pendingInGroup, noOrgRow, orgOnly] = await Promise.all(
        Array.from({ length: 5 }, () => newUser())
      );
      for (const userId of [direct, viaGroup, pendingInGroup, orgOnly]) {
        // eslint-disable-next-line no-await-in-loop
        await seed.membership({ scope: AccessScope.Organization, orgId, actor: { userId }, ...accepted });
      }
      await seed.membership({ scope: AccessScope.Project, orgId, projectId, actor: { userId: direct } });
      await seed.membership({ scope: AccessScope.Project, orgId, projectId, actor: { userId: noOrgRow } });
      const group = await seed.group({ orgId });
      await seed.membership({ scope: AccessScope.Project, orgId, projectId, actor: { groupId: group.id } });
      await seed.groupMember({ groupId: group.id, userId: viaGroup });
      await seed.groupMember({ groupId: group.id, userId: pendingInGroup, isPending: true });

      // Action
      const [reach] = await membershipStore.findPrincipalsInScopes([
        { orgId, projectId, userIds: [direct, viaGroup, pendingInGroup, noOrgRow, orgOnly], groupIds: [] }
      ]);

      // Assert
      expect([...reach.userIds].sort()).toEqual([direct, viaGroup, pendingInGroup].sort());
    });

    test("should count a project row whatever its roles' temporary access, its active flag or the project's deletion", async () => {
      // Setup
      const { seed, membershipStore, orgId, projectId, newProject, newUser } = await arrange();
      const deleting = await newProject(orgId, { deleteAfter: new Date(Date.now() + 60_000) });
      const [running, expired, inactive, inDeleting] = await Promise.all(Array.from({ length: 4 }, () => newUser()));
      for (const userId of [running, expired, inactive, inDeleting]) {
        // eslint-disable-next-line no-await-in-loop
        await seed.membership({ scope: AccessScope.Organization, orgId, actor: { userId }, ...accepted });
      }
      await seed.membership({
        scope: AccessScope.Project,
        orgId,
        projectId,
        actor: { userId: running },
        roles: [{ role: ProjectMembershipRole.Member, temporaryAccessEndTime: new Date(FUTURE()) }]
      });
      await seed.membership({
        scope: AccessScope.Project,
        orgId,
        projectId,
        actor: { userId: expired },
        roles: [{ role: ProjectMembershipRole.Member, temporaryAccessEndTime: PAST() }]
      });
      await seed.membership({
        scope: AccessScope.Project,
        orgId,
        projectId,
        actor: { userId: inactive },
        isActive: false
      });
      await seed.membership({ scope: AccessScope.Project, orgId, projectId: deleting, actor: { userId: inDeleting } });

      // Action
      const [inProject, inDeletingProject] = await membershipStore.findPrincipalsInScopes([
        { orgId, projectId, userIds: [running, expired, inactive], groupIds: [] },
        { orgId, projectId: deleting, userIds: [inDeleting], groupIds: [] }
      ]);

      // Assert
      expect([...inProject.userIds].sort()).toEqual([running, expired, inactive].sort());
      expect([...inDeletingProject.userIds]).toEqual([inDeleting]);
    });

    test("should find no one in a project asked about under another org", async () => {
      // Setup
      const { seed, membershipStore, orgId, projectId, newOrg, newUser } = await arrange();
      const otherOrgId = await newOrg();
      const userId = await newUser();
      await seed.membership({ scope: AccessScope.Organization, orgId: otherOrgId, actor: { userId }, ...accepted });
      await seed.membership({ scope: AccessScope.Project, orgId, projectId, actor: { userId } });
      const group = await seed.group({ orgId: otherOrgId });
      await seed.membership({ scope: AccessScope.Project, orgId, projectId, actor: { groupId: group.id } });

      // Action
      const [reach] = await membershipStore.findPrincipalsInScopes([
        { orgId: otherOrgId, projectId, userIds: [userId], groupIds: [group.id] }
      ]);

      // Assert
      expect(reach.userIds).toEqual(new Set());
      expect(reach.groupIds).toEqual(new Set());
    });

    test("should keep a group the org owns at the org scope and a group with a project row at a project", async () => {
      // Setup
      const { seed, membershipStore, orgId, projectId, newOrg } = await arrange();
      const own = await seed.group({ orgId });
      const linkedFromRoot = await seed.group({ orgId: await newOrg() });
      await seed.membership({ scope: AccessScope.Organization, orgId, actor: { groupId: linkedFromRoot.id } });
      const inProject = await seed.group({ orgId });
      await seed.membership({ scope: AccessScope.Project, orgId, projectId, actor: { groupId: inProject.id } });
      const groupIds = [own.id, linkedFromRoot.id, inProject.id];

      // Action
      const [atOrg, atProject] = await membershipStore.findPrincipalsInScopes([
        { orgId, projectId: null, userIds: [], groupIds },
        { orgId, projectId, userIds: [], groupIds }
      ]);

      // Assert
      expect([...atOrg.groupIds].sort()).toEqual([own.id, inProject.id].sort());
      expect([...atProject.groupIds]).toEqual([inProject.id]);
    });

    test("should judge each scope on its own, one entry per scope in order", async () => {
      // Setup
      const { seed, membershipStore, orgId, projectId, newOrg, newProject, newUser } = await arrange();
      const otherProjectId = await newProject(orgId);
      const otherOrgId = await newOrg();
      const [inFirst, inSecond] = [await newUser(), await newUser()];
      for (const userId of [inFirst, inSecond]) {
        // eslint-disable-next-line no-await-in-loop
        await seed.membership({ scope: AccessScope.Organization, orgId, actor: { userId }, ...accepted });
      }
      await seed.membership({ scope: AccessScope.Project, orgId, projectId, actor: { userId: inFirst } });
      await seed.membership({
        scope: AccessScope.Project,
        orgId,
        projectId: otherProjectId,
        actor: { userId: inSecond }
      });
      const userIds = [inFirst, inSecond];

      // Action
      const reach = await membershipStore.findPrincipalsInScopes([
        { orgId, projectId: otherProjectId, userIds, groupIds: [] },
        { orgId, projectId, userIds, groupIds: [] },
        { orgId: otherOrgId, projectId: null, userIds, groupIds: [] },
        { orgId, projectId: null, userIds: [], groupIds: [] }
      ]);

      // Assert
      expect(reach.map((entry) => [entry.orgId, entry.projectId, [...entry.userIds]])).toEqual([
        [orgId, otherProjectId, [inSecond]],
        [orgId, projectId, [inFirst]],
        [otherOrgId, null, []],
        [orgId, null, []]
      ]);
    });
  });

  describe(`MembershipStore.findOwnUserOrgMemberships contract (${name})`, () => {
    test("should return the users' own rows in the org in any state, not following groups or other orgs", async () => {
      // Setup
      const { seed, membershipStore, orgId, newOrg, newUser } = await arrange();
      const [active, invited, viaGroup, elsewhere] = [
        await newUser(),
        await newUser(),
        await newUser(),
        await newUser()
      ];
      await seed.membership({
        scope: AccessScope.Organization,
        orgId,
        actor: { userId: active },
        status: OrgMembershipStatus.Accepted
      });
      await seed.membership({
        scope: AccessScope.Organization,
        orgId,
        actor: { userId: invited },
        status: OrgMembershipStatus.Invited,
        isActive: false
      });
      const group = await seed.group({ orgId });
      await seed.membership({ scope: AccessScope.Organization, orgId, actor: { groupId: group.id } });
      await seed.groupMember({ groupId: group.id, userId: viaGroup });
      await seed.membership({ scope: AccessScope.Organization, orgId: await newOrg(), actor: { userId: elsewhere } });

      // Action
      const found = await membershipStore.findOwnUserOrgMemberships({
        orgId,
        userIds: [active, invited, viaGroup, elsewhere]
      });

      // Assert
      expect(found).toEqual(
        new Map([
          [active, { isActive: true, status: OrgMembershipStatus.Accepted }],
          [invited, { isActive: false, status: OrgMembershipStatus.Invited }]
        ])
      );
      expect(await membershipStore.findOwnUserOrgMemberships({ orgId, userIds: [] })).toEqual(new Map());
    });
  });
};
