import { randomUUID } from "node:crypto";

import { AccessScope, OrgMembershipRole, TableName, TEventOutbox } from "@app/db/schemas";
import { setupIntegration } from "@app/domains/lib/testing/integration";
import { sealKnexTransaction } from "@app/domains/lib/transactions";
import { EventResultStatus, EventsModule } from "@app/domains/platform/events/ce/module";

import { ActorRef } from "../../models/actor-ref";
import { accessControlServices } from "../../testing/access-control-services";
import { ORG_MEMBERSHIP_EVENTS, OrgMembershipEventPayloadSchema } from "../helpers/membership-events";

const ORG_ADMIN_REFUSAL =
  "This action would leave the organization with no admin. Promote another user to admin first.";

// An org exit as legacy runs it: its own Knex transaction, Access Control joined through within(tx), and a legacy row
// (the user's alias) removed beside it.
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
    { root, subOrg, leaver, leaverMembership, project }: Awaited<ReturnType<typeof arrange>>,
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
          refusal: ORG_ADMIN_REFUSAL
        }
      });
      await trx(TableName.UserAliases).where({ userId: leaver.id, orgId: root.id }).delete();
      await memberships.removeMembers({
        scope: { scope: AccessScope.Organization, orgId: subOrg.id },
        actors: [ActorRef.user(leaver.id)],
        emitRemovalEvent: false
      });
      await memberships.removeFromOrgOwnedGroups({
        orgIds: [root.id, subOrg.id],
        userIds: [leaver.id],
        identityIds: []
      });
      await memberships.revokeProjectAccessInOrgs({
        orgIds: [root.id, subOrg.id],
        projectIds: [project.id],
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
