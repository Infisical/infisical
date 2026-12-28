import { randomUUID } from "node:crypto";

import { Knex } from "knex";

import { AccessScope, OrgMembershipRole, ProjectMembershipRole, TableName, TEventOutbox } from "@app/db/schemas";
import { Actor } from "@app/domains/lib/actor-context";
import { setupIntegration } from "@app/domains/lib/testing/integration";
import { sealKnexTransaction } from "@app/domains/lib/transactions";
import { EventResultStatus, EventsModule } from "@app/domains/platform/events/ce/module";
import { PgSqlLock } from "@app/keystore/keystore";

import { ACCESS_CONTROL_LOCK_IDS } from "../../data-access/access-control-locks";
import { accessControlServices } from "../../testing/access-control-services";
import { ORG_MEMBERSHIP_EVENTS, OrgMembershipEventPayloadSchema } from "../helpers/membership-events";

// Polls pg_locks until a session waits on the advisory key, instead of guessing with a sleep.
const waitForAdvisoryWaiter = async (db: Knex, key: number) => {
  for (let attempt = 0; attempt < 5000; attempt += 1) {
    // eslint-disable-next-line no-await-in-loop
    const waiting: { rows: unknown[] } = await db.raw(
      `SELECT 1 FROM pg_locks WHERE locktype = 'advisory' AND NOT granted AND objid = (?::bigint & x'ffffffff'::bigint)`,
      [key]
    );
    if (waiting.rows.length) return;
  }
  throw new Error(`Nothing waited on advisory lock ${key}`);
};

const ORG_ADMIN_REFUSAL =
  "This action would leave the organization with no admin. Promote another user to admin first.";
const PROJECT_ROLES = Object.values(ProjectMembershipRole);

describe("Access Control locks", () => {
  test("should take the exact keys legacy writers take", () => {
    // Setup
    const id = "6f1c2b3a-1111-4111-8111-111111111111";

    // Action
    const keys = [
      ACCESS_CONTROL_LOCK_IDS.orgAccessReconcile(id),
      ACCESS_CONTROL_LOCK_IDS.orgAccessReconcileScope(id),
      ACCESS_CONTROL_LOCK_IDS.lastAdminGuard("org", id),
      ACCESS_CONTROL_LOCK_IDS.lastAdminGuard("project", id)
    ];

    // Assert
    expect(keys).toEqual([
      PgSqlLock.OrgAccessReconcile(id),
      PgSqlLock.OrgAccessReconcileScope(id),
      PgSqlLock.LastAdminGuard("org", id),
      PgSqlLock.LastAdminGuard("project", id)
    ]);
  });
});

describe("MembershipService on Postgres", () => {
  const h = setupIntegration();

  test("should save only projects the user is a direct member of as favorites, and read them back", async () => {
    // Setup
    const { membershipService } = accessControlServices(h.db);
    const org = await h.factories.organization();
    const user = await h.factories.user();
    await h.factories.orgMembership({ orgId: org.id, userId: user.id, role: OrgMembershipRole.Member });
    const [joined, other] = await Promise.all([
      h.factories.project({ orgId: org.id, environments: [] }),
      h.factories.project({ orgId: org.id, environments: [] })
    ]);
    await h.factories.projectMembership({ orgId: org.id, projectId: joined.project.id, userId: user.id });

    // Action
    const saved = await membershipService.setProjectFavorites({
      orgId: org.id,
      userId: user.id,
      projectIds: [other.project.id, joined.project.id, joined.project.id, randomUUID()]
    });

    // Assert
    expect(saved).toEqual([joined.project.id]);
    expect(await membershipService.getProjectFavorites({ orgId: org.id, userId: user.id })).toEqual([
      joined.project.id
    ]);
  });

  test("should refuse favorites to a user who reaches the org only through a group", async () => {
    // Setup
    const { membershipService } = accessControlServices(h.db);
    const org = await h.factories.organization();
    const user = await h.factories.user();
    const [group] = await h
      .db(TableName.Groups)
      .insert({ orgId: org.id, name: `group-${randomUUID()}`, slug: `group-${randomUUID()}` })
      .returning("*");
    await h.db(TableName.UserGroupMembership).insert({ groupId: group.id, userId: user.id, isPending: false });
    const [groupMembership] = await h
      .db(TableName.Membership)
      .insert({ scope: AccessScope.Organization, scopeOrgId: org.id, actorGroupId: group.id, isActive: true })
      .returning("*");
    await h.db(TableName.MembershipRole).insert({ membershipId: groupMembership.id, role: OrgMembershipRole.Member });

    // Action
    const result = membershipService.setProjectFavorites({ orgId: org.id, userId: user.id, projectIds: [] });

    // Assert
    await expect(result).rejects.toThrow(
      "Project favorites can only be updated when you have direct membership in the organization."
    );
    expect(await membershipService.getProjectFavorites({ orgId: org.id, userId: user.id })).toEqual([]);
  });

  test("should leave one admin when the org's two admins are removed at once", async () => {
    // Setup
    const { membershipService } = accessControlServices(h.db);
    const org = await h.factories.organization();
    const [first, second] = await Promise.all([h.factories.user(), h.factories.user()]);
    await h.factories.orgMembership({ orgId: org.id, userId: first.id });
    await h.factories.orgMembership({ orgId: org.id, userId: second.id });
    const remove = (userId: string) =>
      membershipService.removeMembers({
        scope: { scope: AccessScope.Organization, orgId: org.id },
        actors: [Actor.user(userId)],
        mustRetainRole: {
          role: OrgMembershipRole.Admin,
          scope: { scope: "org", orgId: org.id },
          holders: { usersOnly: true, countsUnexpiredTemporary: false },
          enforced: "always",
          refusal: ORG_ADMIN_REFUSAL
        }
      });

    // Action
    const results = await Promise.allSettled([remove(first.id), remove(second.id)]);

    // Assert
    expect(results.filter((result) => result.status === "rejected")).toHaveLength(1);
    const left = await h.db(TableName.Membership).where({ scope: AccessScope.Organization, scopeOrgId: org.id });
    expect(left).toHaveLength(1);
  });

  test.each(["remove", "demote"] as const)(
    "should refuse to %s an admin promoted after the owner judged the holders when it is now the only one",
    async (change) => {
      // Setup
      const { membershipService } = accessControlServices(h.db);
      const org = await h.factories.organization();
      const { project } = await h.factories.project({ orgId: org.id, environments: [] });
      const [userA, userB] = await Promise.all([h.factories.user(), h.factories.user()]);
      const a = await h.factories.projectMembership({ orgId: org.id, projectId: project.id, userId: userA.id });
      const b = await h.factories.projectMembership({
        orgId: org.id,
        projectId: project.id,
        userId: userB.id,
        role: ProjectMembershipRole.Member
      });
      const projectScope = { scope: AccessScope.Project as const, orgId: org.id, projectId: project.id };
      const judgedBeforeTheWrite = {
        role: ProjectMembershipRole.Admin,
        scope: { scope: "project" as const, projectId: project.id },
        holders: { usersOnly: false, countsUnexpiredTemporary: false },
        judgedHolders: { canAct: [a.id], cannotAct: [] },
        enforced: "when-losing-a-holder" as const,
        refusal: "At least one Admin must remain."
      };
      await membershipService.changeMembership({
        membershipId: b.id,
        roles: [{ role: ProjectMembershipRole.Admin, isTemporary: false }],
        builtInRoles: PROJECT_ROLES,
        plan: { customRoles: false, temporaryAccess: false }
      });
      await membershipService.removeMembers({ scope: projectScope, membershipIds: [a.id] });

      // Action
      const result =
        change === "remove"
          ? membershipService.removeMembers({
              scope: projectScope,
              membershipIds: [b.id],
              mustRetainRole: judgedBeforeTheWrite
            })
          : membershipService.changeMembership({
              membershipId: b.id,
              roles: [{ role: ProjectMembershipRole.Member, isTemporary: false }],
              builtInRoles: PROJECT_ROLES,
              plan: { customRoles: false, temporaryAccess: false },
              mustRetainRole: judgedBeforeTheWrite
            });

      // Assert
      await expect(result).rejects.toThrow("At least one Admin must remain.");
      expect(await h.db(TableName.MembershipRole).where({ membershipId: b.id }).pluck("role")).toEqual([
        ProjectMembershipRole.Admin
      ]);
    }
  );

  test("should return the membership as saved, with the updatedAt the write set", async () => {
    // Setup
    const { membershipService } = accessControlServices(h.db);
    const org = await h.factories.organization();
    const [admin, member] = await Promise.all([h.factories.user(), h.factories.user()]);
    await h.factories.orgMembership({ orgId: org.id, userId: admin.id });
    await h.factories.orgMembership({ orgId: org.id, userId: member.id, role: OrgMembershipRole.Member });
    const [row] = await h
      .db(TableName.Membership)
      .where({ scope: AccessScope.Organization, scopeOrgId: org.id, actorUserId: member.id });

    // Action
    const { membership } = await membershipService.changeMembership({ membershipId: row.id, isActive: false });

    // Assert
    const [stored] = await h.db(TableName.Membership).where({ id: row.id });
    expect(membership.isActive).toBe(false);
    expect(membership.toJSON().updatedAt).toEqual(stored.updatedAt);
    expect(new Date(membership.toJSON().updatedAt).getTime()).toBeGreaterThan(new Date(row.updatedAt).getTime());
  });

  test("should wait for a legacy holder of the actor's org-access lock and see the removal it committed", async () => {
    // Setup
    const { membershipService } = accessControlServices(h.db);
    const org = await h.factories.organization();
    const user = await h.factories.user();
    const orgMembership = await h.factories.orgMembership({ orgId: org.id, userId: user.id });
    const { project } = await h.factories.project({ orgId: org.id, environments: [] });
    const legacyRemoval = await h.db.transaction();
    await legacyRemoval.raw("SELECT pg_advisory_xact_lock(?)", [PgSqlLock.OrgAccessReconcile(user.id)]);

    // Action
    const adding = membershipService.addMembers({
      scope: { scope: AccessScope.Project, orgId: org.id, projectId: project.id },
      actors: [Actor.user(user.id)],
      roles: [{ role: ProjectMembershipRole.Viewer, isTemporary: false }],
      builtInRoles: PROJECT_ROLES,
      plan: { customRoles: true, temporaryAccess: true },
      parentAccess: { rootOrgId: org.id }
    });
    await waitForAdvisoryWaiter(h.db, PgSqlLock.OrgAccessReconcile(user.id));
    await legacyRemoval(TableName.MembershipRole).where({ membershipId: orgMembership.id }).delete();
    await legacyRemoval(TableName.Membership).where({ id: orgMembership.id }).delete();
    await legacyRemoval.commit();

    // Assert
    await expect(adding).rejects.toThrow("is no longer an active member of this organization");
    const projectRows = await h
      .db(TableName.Membership)
      .where({ scope: AccessScope.Project, scopeProjectId: project.id });
    expect(projectRows).toHaveLength(0);
  });

  test("should drop what it wrote inside a legacy transaction that rolls back", async () => {
    // Setup
    const { membershipService } = accessControlServices(h.db);
    const org = await h.factories.organization();
    const user = await h.factories.user();

    // Action
    const result = h.db.transaction(async (trx) => {
      await membershipService.within(sealKnexTransaction(trx)).addMembers({
        scope: { scope: AccessScope.Organization, orgId: org.id },
        actors: [Actor.user(user.id)],
        roles: [{ role: OrgMembershipRole.Admin, isTemporary: false }],
        customRoleIds: new Map()
      });
      throw new Error("legacy caller failed");
    });

    // Assert
    await expect(result).rejects.toThrow("legacy caller failed");
    const rows = await h.db(TableName.Membership).where({ scope: AccessScope.Organization, scopeOrgId: org.id });
    expect(rows).toHaveLength(0);
  });
});

// Org exit the way legacy runs it: its own Knex transaction, within(tx), and a legacy row removed beside it.
describe("Org exit through MembershipsTransaction on Postgres", () => {
  const h = setupIntegration();

  const build = () => {
    const consumer = `it-org-exit-${randomUUID().slice(0, 8)}`;
    const events = new EventsModule({
      db: h.db,
      queueService: {} as never,
      cronJob: {} as never,
      isSecondaryInstance: false,
      isGeneralWorkerRunModeEnabled: false,
      isTelemetryEnabled: false
    });
    events.registerConsumer({
      name: consumer,
      dataSchema: OrgMembershipEventPayloadSchema,
      subscribesTo: (type) => (ORG_MEMBERSHIP_EVENTS as readonly string[]).includes(type),
      handle: async (batch) => batch.map((event) => ({ id: event.id, status: EventResultStatus.Delivered }))
    });
    const { membershipService } = accessControlServices(h.db, events.eventEmitterService);
    const outbox = () => h.db(TableName.EventOutbox).where({ consumer }).select<TEventOutbox[]>("*");
    return { membershipService, outbox };
  };

  const arrange = async () => {
    const root = await h.factories.organization();
    const subOrg = await h.factories.organization({ rootOrgId: root.id, parentOrgId: root.id });
    const [admin, leaver] = await Promise.all([h.factories.user(), h.factories.user()]);
    await h.factories.orgMembership({ orgId: root.id, userId: admin.id });
    const leaverMembership = await h.factories.orgMembership({
      orgId: root.id,
      userId: leaver.id,
      role: OrgMembershipRole.Member
    });
    await h.factories.orgMembership({ orgId: subOrg.id, userId: leaver.id, role: OrgMembershipRole.Member });
    const { project } = await h.factories.project({ orgId: root.id, environments: [] });
    await h.factories.projectMembership({ orgId: root.id, projectId: project.id, userId: leaver.id });
    await h.db(TableName.AdditionalPrivilege).insert({
      name: `privilege-${randomUUID()}`,
      actorUserId: leaver.id,
      projectId: project.id,
      orgId: root.id,
      permissions: JSON.stringify([])
    });
    const [group] = await h
      .db(TableName.Groups)
      .insert({ orgId: root.id, name: `group-${randomUUID()}`, slug: `group-${randomUUID()}` })
      .returning("*");
    await h.db(TableName.UserGroupMembership).insert({ userId: leaver.id, groupId: group.id });
    await h.db(TableName.UserAliases).insert({
      userId: leaver.id,
      orgId: root.id,
      aliasType: "oidc",
      externalId: randomUUID()
    });
    return { root, subOrg, leaver, leaverMembership, project };
  };

  const exit = async (
    membershipService: ReturnType<typeof build>["membershipService"],
    { root, subOrg, leaver, leaverMembership }: Awaited<ReturnType<typeof arrange>>,
    failAtEnd = false
  ) =>
    h.db.transaction(async (trx) => {
      const memberships = membershipService.within(sealKnexTransaction(trx));
      await memberships.removeMembers({
        scope: { scope: AccessScope.Organization, orgId: root.id },
        membershipIds: [leaverMembership.id],
        mustRetainRole: {
          role: OrgMembershipRole.Admin,
          scope: { scope: "org", orgId: root.id },
          holders: { usersOnly: true, countsUnexpiredTemporary: false },
          enforced: "always",
          refusal: ORG_ADMIN_REFUSAL
        }
      });
      await trx(TableName.UserAliases).where({ userId: leaver.id, orgId: root.id }).delete();
      await memberships.removeMembers({
        scope: { scope: AccessScope.Organization, orgId: subOrg.id },
        actors: [Actor.user(leaver.id)],
        emitRemovalEvent: false
      });
      await memberships.removeFromOrgOwnedGroups({
        orgIds: [root.id, subOrg.id],
        userIds: [leaver.id],
        identityIds: []
      });
      await memberships.revokeProjectAccessInOrgs({
        orgIds: [root.id, subOrg.id],
        userIds: [leaver.id],
        identityIds: []
      });
      if (failAtEnd) throw new Error("legacy cleanup failed");
    });

  const leftFor = async (userId: string) => ({
    memberships: await h.db(TableName.Membership).where({ actorUserId: userId }),
    privileges: await h.db(TableName.AdditionalPrivilege).where({ actorUserId: userId }),
    groupLinks: await h.db(TableName.UserGroupMembership).where({ userId }),
    aliases: await h.db(TableName.UserAliases).where({ userId })
  });

  test("should remove the leaver's org, sub-org and project rows, privileges, group links and alias, and emit one removal", async () => {
    // Setup
    const { membershipService, outbox } = build();
    const arranged = await arrange();

    // Action
    await exit(membershipService, arranged);

    // Assert
    expect(await leftFor(arranged.leaver.id)).toEqual({ memberships: [], privileges: [], groupLinks: [], aliases: [] });
    const rows = await outbox();
    expect(rows.map((row) => row.eventType)).toEqual(["com.infisical.organization.membership.removed.v1"]);
    expect(rows[0].payload).toMatchObject({
      orgId: arranged.root.id,
      actorType: "user",
      actorId: arranged.leaver.id
    });
  });

  test("should leave every row and emit nothing when the legacy transaction rolls back", async () => {
    // Setup
    const { membershipService, outbox } = build();
    const arranged = await arrange();

    // Action
    const result = exit(membershipService, arranged, true);

    // Assert
    await expect(result).rejects.toThrow("legacy cleanup failed");
    const left = await leftFor(arranged.leaver.id);
    expect([left.memberships.length, left.privileges.length, left.groupLinks.length, left.aliases.length]).toEqual([
      3, 1, 1, 1
    ]);
    expect(await outbox()).toEqual([]);
  });
});

// A sub-org removing a root identity the way legacy `removeIdentityFromOrg` does: the sub-org's own groups, its
// projects and its org row go, and what the root org granted stays.
describe("Identity removal from a sub-org through MembershipsTransaction on Postgres", () => {
  const h = setupIntegration();

  const arrange = async () => {
    const root = await h.factories.organization();
    const subOrg = await h.factories.organization({ rootOrgId: root.id, parentOrgId: root.id });
    const [identity] = await h.db(TableName.Identity).insert({ name: "leaver", orgId: root.id }).returning("*");
    const membership = (scopeOrgId: string, scopeProjectId?: string) =>
      h.db(TableName.Membership).insert({
        scope: scopeProjectId ? AccessScope.Project : AccessScope.Organization,
        scopeOrgId,
        scopeProjectId,
        actorIdentityId: identity.id,
        isActive: true
      });
    const privilege = async (orgId: string, projectId: string) => {
      const [row] = await h
        .db(TableName.AdditionalPrivilege)
        .insert({
          name: `privilege-${randomUUID()}`,
          actorIdentityId: identity.id,
          projectId,
          orgId,
          permissions: JSON.stringify([])
        })
        .returning("id");
      return row.id as string;
    };
    const group = async (orgId: string) => {
      const [row] = await h
        .db(TableName.Groups)
        .insert({ orgId, name: `group-${randomUUID()}`, slug: `group-${randomUUID()}` })
        .returning("*");
      await h.db(TableName.IdentityGroupMembership).insert({ identityId: identity.id, groupId: row.id });
      return row.id as string;
    };
    await membership(root.id);
    await membership(subOrg.id);
    const { project: subProject } = await h.factories.project({ orgId: subOrg.id, environments: [] });
    const { project: rootProject } = await h.factories.project({ orgId: root.id, environments: [] });
    await membership(subOrg.id, subProject.id);
    await membership(root.id, rootProject.id);
    return {
      subOrg,
      identity,
      subPrivilegeId: await privilege(subOrg.id, subProject.id),
      rootPrivilegeId: await privilege(root.id, rootProject.id),
      subGroupId: await group(subOrg.id),
      rootGroupId: await group(root.id)
    };
  };

  test("should remove its sub-org project rows, privileges and own groups, and keep the root org's", async () => {
    // Setup
    const { membershipService } = accessControlServices(h.db);
    const { subOrg, identity, subPrivilegeId, rootPrivilegeId, subGroupId, rootGroupId } = await arrange();
    const actors = { orgIds: [subOrg.id], userIds: [], identityIds: [identity.id] };

    // Action
    await h.db.transaction(async (trx) => {
      const memberships = membershipService.within(sealKnexTransaction(trx));
      await memberships.removeFromOrgOwnedGroups(actors);
      await memberships.revokeProjectAccessInOrgs(actors);
      await memberships.removeMembers({
        scope: { scope: AccessScope.Organization, orgId: subOrg.id },
        actors: [Actor.identity(identity.id)],
        emitRemovalEvent: false
      });
    });

    // Assert
    const privileges = (await h
      .db(TableName.AdditionalPrivilege)
      .where({ actorIdentityId: identity.id })
      .pluck("id")) as string[];
    expect(privileges).toEqual([rootPrivilegeId]);
    expect(privileges).not.toContain(subPrivilegeId);
    const groups = (await h
      .db(TableName.IdentityGroupMembership)
      .where({ identityId: identity.id })
      .pluck("groupId")) as string[];
    expect(groups).toEqual([rootGroupId]);
    expect(groups).not.toContain(subGroupId);
    expect(await h.db(TableName.Membership).where({ actorIdentityId: identity.id, scopeOrgId: subOrg.id })).toEqual([]);
  });
});
