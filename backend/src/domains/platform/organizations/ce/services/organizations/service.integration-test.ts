import { randomUUID } from "node:crypto";

import { Knex } from "knex";

import { AccessScope, OrgMembershipRole, OrgMembershipStatus, TableName, TEventOutbox } from "@app/db/schemas";
import { StateConflictError } from "@app/domains/lib/errors";
import { setupIntegration } from "@app/domains/lib/testing/integration";
import { sealKnexTransaction } from "@app/domains/lib/transactions";
import { EventResultStatus, EventsModule } from "@app/domains/platform/events/ce/module";
import { PgSqlLock } from "@app/keystore/keystore";
import { ActorType } from "@app/lib/auth/actor-types";

import { ORGANIZATION_LOCK_IDS } from "../../data-access/organization-locks";
import { buildOrganizationsModule } from "../../testing/organizations-module";
import { OrganizationModifiedEventV1 } from "../helpers/organization-events";

// Runs create and delete like the legacy orchestrators: their own Knex transaction, joined through within(tx).
describe("OrganizationsTransaction create and delete on Postgres", () => {
  const h = setupIntegration();

  const build = () => {
    const consumer = `it-org-deleted-${randomUUID().slice(0, 8)}`;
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
      dataSchema: OrganizationModifiedEventV1.data,
      subscribesTo: (type) => type === OrganizationModifiedEventV1.type,
      handle: async (batch) => batch.map((event) => ({ id: event.id, status: EventResultStatus.Delivered }))
    });
    const { organizationsService } = buildOrganizationsModule(h.db, {
      eventEmitterService: events.eventEmitterService
    });
    const outbox = () => h.db(TableName.EventOutbox).where({ consumer }).select<TEventOutbox[]>("*");
    return { organizationsService, outbox };
  };

  const membershipsOf = (orgId: string) =>
    h.db(TableName.Membership).where({ scope: AccessScope.Organization, scopeOrgId: orgId }).select("*");

  test("should take the same create lock legacy writers take", () => {
    // Setup
    const userId = randomUUID();

    // Action
    const key = ORGANIZATION_LOCK_IDS.createOrganization(userId);

    // Assert
    expect(key).toBe(PgSqlLock.CreateOrganization(userId));
  });

  test("should refuse a creator's second org while the first is still being created", async () => {
    // Setup
    const { organizationsService } = build();
    const user = await h.factories.user();
    let releaseFirst!: () => void;
    const firstHolds = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    let firstCreated!: () => void;
    const created = new Promise<void>((resolve) => {
      firstCreated = resolve;
    });
    const input = { name: "First", creatorUserId: user.id, limitToOneOrgPerCreator: true };

    // Action
    const first = h.db.transaction(async (trx) => {
      const org = await organizationsService.within(sealKnexTransaction(trx)).createOrganization(input);
      firstCreated();
      await firstHolds;
      return org;
    });
    await created;
    const second = h.db
      .transaction((trx) =>
        organizationsService.within(sealKnexTransaction(trx)).createOrganization({ ...input, name: "Second" })
      )
      .then(
        () => null,
        (error: unknown) => error
      );
    const secondError = await second;
    releaseFirst();
    const firstOrg = await first;

    // Assert
    expect(secondError).toBeInstanceOf(StateConflictError);
    expect((secondError as Error).message).toBe(
      "Another organization is already being created for your account. Try again in a moment."
    );
    const createdOrgs = await h.db(TableName.Organization).where({ createdByUserId: user.id }).select("id");
    expect(createdOrgs.map((row) => row.id)).toEqual([firstOrg.id]);
  });

  test("should refuse a creator's second org once the first committed", async () => {
    // Setup
    const { organizationsService } = build();
    const user = await h.factories.user();
    const input = { name: "First", creatorUserId: user.id, limitToOneOrgPerCreator: true };
    await h.db.transaction((trx) => organizationsService.within(sealKnexTransaction(trx)).createOrganization(input));

    // Action
    const result = h.db.transaction((trx) =>
      organizationsService.within(sealKnexTransaction(trx)).createOrganization({ ...input, name: "Second" })
    );

    // Assert
    await expect(result).rejects.toThrow(
      "You have already created an organization. Ask an administrator of an existing organization to invite you."
    );
  });

  test("should leave no org and no membership when the caller's transaction rolls back", async () => {
    // Setup
    const { organizationsService } = build();
    const user = await h.factories.user();
    let orgId = "";

    // Action
    const result = h.db.transaction(async (trx) => {
      const org = await organizationsService
        .within(sealKnexTransaction(trx))
        .createOrganization({ name: "Doomed", creatorUserId: user.id });
      orgId = org.id;
      throw new Error("product bootstrap failed");
    });

    // Assert
    await expect(result).rejects.toThrow("product bootstrap failed");
    expect(orgId).not.toBe("");
    expect(await h.db(TableName.Organization).where({ id: orgId }).first()).toBeUndefined();
    expect(await membershipsOf(orgId)).toEqual([]);
  });

  test("should delete the org with its memberships and write one deletion event in the same transaction", async () => {
    // Setup
    const { organizationsService, outbox } = build();
    const user = await h.factories.user();
    const org = await h.db.transaction((trx) =>
      organizationsService.within(sealKnexTransaction(trx)).createOrganization({ name: "Gone", creatorUserId: user.id })
    );

    // Action
    await h.db.transaction((trx) => organizationsService.within(sealKnexTransaction(trx)).deleteOrganization(org.id));

    // Assert
    expect(await h.db(TableName.Organization).where({ id: org.id }).first()).toBeUndefined();
    expect(await membershipsOf(org.id)).toEqual([]);
    const rows = await outbox();
    expect(rows.map((row) => row.eventType)).toEqual([OrganizationModifiedEventV1.type]);
    expect(rows[0].payload).toMatchObject({ organizationId: org.id, rootOrgId: null, modificationType: "deleted" });
  });

  test("should keep the org and write no event when the delete's transaction rolls back", async () => {
    // Setup
    const { organizationsService, outbox } = build();
    const org = await h.factories.organization();

    // Action
    const result = h.db.transaction(async (trx) => {
      await organizationsService.within(sealKnexTransaction(trx)).deleteOrganization(org.id);
      throw new Error("last member check failed");
    });

    // Assert
    await expect(result).rejects.toThrow("last member check failed");
    expect(await h.db(TableName.Organization).where({ id: org.id }).first()).toBeDefined();
    expect(await outbox()).toEqual([]);
  });
});

// Identity create runs its seat limit check on the caller's tx (see ../../../AGENTS.md).
describe("OrganizationsService.within", () => {
  const h = setupIntegration();

  const build = () => buildOrganizationsModule(h.db).organizationsService;

  const orgTree = async () => {
    const root = await h.factories.organization();
    const sub = await h.factories.organization({ rootOrgId: root.id, parentOrgId: root.id });
    return { root, sub };
  };

  const insertOrgIdentity = async (trx: Knex, orgId: string) => {
    const [identity] = await trx(TableName.Identity)
      .insert({ name: `identity-${randomUUID()}`, orgId })
      .returning("id");
    await trx(TableName.Membership).insert({
      scope: AccessScope.Organization,
      scopeOrgId: orgId,
      actorIdentityId: (identity as { id: string }).id
    });
  };

  test("should make a concurrent seat count wait for the add holding the lock, then see it", async () => {
    // Setup
    const { root, sub } = await orgTree();
    const service = build();
    let releaseFirst!: () => void;
    const firstHolds = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    let firstLocked!: () => void;
    const locked = new Promise<void>((resolve) => {
      firstLocked = resolve;
    });
    let secondCounted = false;

    // Action
    const first = h.db.transaction(async (trx) => {
      await service.within(sealKnexTransaction(trx)).lockAndCountBillableOrgActors(root.id);
      firstLocked();
      await firstHolds;
      await insertOrgIdentity(trx, sub.id);
    });
    await locked;
    const second = h.db
      .transaction(async (trx) => service.within(sealKnexTransaction(trx)).lockAndCountBillableOrgActors(sub.id))
      .then((counts) => {
        secondCounted = true;
        return counts;
      });
    await new Promise((resolve) => {
      setTimeout(resolve, 200);
    });
    const countedWhileLocked = secondCounted;
    releaseFirst();
    const [, counts] = await Promise.all([first, second]);

    // Assert
    expect(countedWhileLocked).toBe(false);
    expect(counts).toEqual({ users: 0, identities: 1 });
  });

  test("should return no seat count for an org that does not exist", async () => {
    // Setup
    const service = build();

    // Action
    const counts = await h.db.transaction(async (trx) =>
      service.within(sealKnexTransaction(trx)).lockAndCountBillableOrgActors(randomUUID())
    );

    // Assert
    expect(counts).toBeNull();
  });
});

describe("OrganizationsService.listSubOrganizations on Postgres", () => {
  const h = setupIntegration();

  test("should list only the sub-orgs a user or identity reaches directly or through a group, in any status", async () => {
    // Setup
    const { organizationsService } = buildOrganizationsModule(h.db);
    const root = await h.factories.organization();
    const otherRoot = await h.factories.organization();
    const user = await h.factories.user();
    const [direct, viaGroup, invited, identityOnly] = await Promise.all(
      ["Direct", "Via group", "Invited", "Identity only"].map((name) =>
        h.factories.organization({ name, rootOrgId: root.id, parentOrgId: root.id })
      )
    );
    const elsewhere = await h.factories.organization({ rootOrgId: otherRoot.id, parentOrgId: otherRoot.id });
    await h.factories.orgMembership({ orgId: direct.id, userId: user.id, role: OrgMembershipRole.Member });
    await h.factories.orgMembership({ orgId: elsewhere.id, userId: user.id, role: OrgMembershipRole.Member });
    await h.db(TableName.Membership).insert({
      scope: AccessScope.Organization,
      scopeOrgId: invited.id,
      actorUserId: user.id,
      status: OrgMembershipStatus.Invited,
      isActive: false
    });
    const [group] = await h.db(TableName.Groups).insert({ orgId: root.id, name: "g", slug: "g-slug" }).returning("*");
    await h.db(TableName.UserGroupMembership).insert({ userId: user.id, groupId: group.id, isPending: true });
    await h
      .db(TableName.Membership)
      .insert({ scope: AccessScope.Organization, scopeOrgId: viaGroup.id, actorGroupId: group.id, isActive: true });
    const [identity] = await h.db(TableName.Identity).insert({ name: "machine", orgId: root.id }).returning("*");
    await h.db(TableName.Membership).insert({
      scope: AccessScope.Organization,
      scopeOrgId: identityOnly.id,
      actorIdentityId: identity.id,
      isActive: true
    });

    // Action
    const forUser = await organizationsService.listSubOrganizations({
      rootOrgId: root.id,
      accessibleTo: { actorType: ActorType.USER, actorId: user.id },
      limit: 2
    });
    const forIdentity = await organizationsService.listSubOrganizations({
      rootOrgId: root.id,
      accessibleTo: { actorType: ActorType.IDENTITY, actorId: identity.id }
    });
    const all = await organizationsService.listSubOrganizations({ rootOrgId: root.id });

    // Assert
    expect(forUser.totalCount).toBe(3);
    expect(forUser.subOrgs.map((org) => org.id)).toEqual([direct.id, invited.id]);
    expect(forIdentity.subOrgs.map((org) => org.id)).toEqual([identityOnly.id]);
    expect(all.totalCount).toBe(4);
  });
});

describe("OrganizationsService user organization reads on Postgres", () => {
  const h = setupIntegration();

  const arrange = async () => {
    const { organizationsService } = buildOrganizationsModule(h.db);
    const user = await h.factories.user();
    const other = await h.factories.user();
    const subOf = (rootOrgId: string, enforceMfa = false) =>
      h.factories.organization({ rootOrgId, parentOrgId: rootOrgId, enforceMfa });
    const member = async (
      orgId: string,
      actor: { actorUserId: string } | { actorGroupId: string },
      {
        status = null,
        isActive = true,
        roles = [OrgMembershipRole.Member]
      }: { status?: string | null; isActive?: boolean; roles?: string[] } = {}
    ) => {
      const [row] = await h
        .db(TableName.Membership)
        .insert({ scope: AccessScope.Organization, scopeOrgId: orgId, ...actor, status, isActive })
        .returning("*");
      if (roles.length)
        await h.db(TableName.MembershipRole).insert(roles.map((role) => ({ membershipId: row.id, role })));
    };
    const groupWith = async (orgId: string, userId: string, isPending: boolean) => {
      const [group] = await h
        .db(TableName.Groups)
        .insert({ orgId, name: `g-${randomUUID()}`, slug: `g-${randomUUID()}` })
        .returning("*");
      await h.db(TableName.UserGroupMembership).insert({ groupId: group.id, userId, isPending });
      return group.id as string;
    };
    return { organizationsService, user, other, subOf, member, groupWith };
  };

  test("should list a row per role of each direct root membership, invitations, role-less rows and sub-orgs left out", async () => {
    // Setup
    const { organizationsService, user, subOf, member } = await arrange();
    const [admin, invited, roleless, inactive] = await Promise.all([1, 2, 3, 4].map(() => h.factories.organization()));
    const sub = await subOf(admin.id);
    await member(
      admin.id,
      { actorUserId: user.id },
      { status: OrgMembershipStatus.Accepted, roles: ["admin", "custom"] }
    );
    await member(invited.id, { actorUserId: user.id }, { status: OrgMembershipStatus.Invited, isActive: false });
    await member(roleless.id, { actorUserId: user.id }, { roles: [] });
    await member(inactive.id, { actorUserId: user.id }, { status: OrgMembershipStatus.Accepted, isActive: false });
    await member(sub.id, { actorUserId: user.id }, { status: OrgMembershipStatus.Accepted });

    // Action
    const organizations = await organizationsService.listUserOrganizations(user.id);

    // Assert
    expect(organizations.map((org) => [org.id, org.userRole, org.userStatus, org.orgAuthMethod]).sort()).toEqual(
      [
        [admin.id, "admin", OrgMembershipStatus.Accepted, ""],
        [admin.id, "custom", OrgMembershipStatus.Accepted, ""],
        [inactive.id, OrgMembershipRole.Member, OrgMembershipStatus.Accepted, ""]
      ].sort()
    );
    expect(organizations.every((org) => org.name && org.slug)).toBe(true);
  });

  test("should list every directly joined root with the sub-orgs reached directly or through a group, in any status", async () => {
    // Setup
    const { organizationsService, user, other, subOf, member, groupWith } = await arrange();
    const root = await h.factories.organization();
    const invitedRoot = await h.factories.organization();
    const groupOnlyRoot = await h.factories.organization();
    const [direct, viaPendingGroup, othersOnly] = [await subOf(root.id), await subOf(root.id), await subOf(root.id)];
    const invitedRootSub = await subOf(invitedRoot.id);
    const groupOnlyRootSub = await subOf(groupOnlyRoot.id);
    const group = await groupWith(root.id, user.id, true);
    await member(root.id, { actorUserId: user.id }, { status: OrgMembershipStatus.Accepted });
    await member(invitedRoot.id, { actorUserId: user.id }, { status: OrgMembershipStatus.Invited, isActive: false });
    await member(direct.id, { actorUserId: user.id }, { status: OrgMembershipStatus.Accepted });
    await member(direct.id, { actorGroupId: group }, { isActive: false });
    await member(viaPendingGroup.id, { actorGroupId: group }, { status: OrgMembershipStatus.Invited });
    await member(othersOnly.id, { actorUserId: other.id }, { status: OrgMembershipStatus.Accepted });
    await member(invitedRootSub.id, { actorUserId: user.id }, { status: OrgMembershipStatus.Accepted, roles: [] });
    await member(groupOnlyRoot.id, { actorGroupId: group });
    await member(groupOnlyRootSub.id, { actorUserId: user.id });

    // Action
    const organizations = await organizationsService.listUserOrganizationsWithSubOrgs(user.id);
    const stranger = await organizationsService.listUserOrganizationsWithSubOrgs(randomUUID());

    // Assert
    expect(
      organizations
        .map((org) => [org.id, org.subOrganizations.map((subOrg) => subOrg.id).sort()] as const)
        .sort((a, b) => a[0].localeCompare(b[0]))
    ).toEqual(
      (
        [
          [root.id, [direct.id, viaPendingGroup.id].sort()],
          [invitedRoot.id, [invitedRootSub.id]]
        ] as const
      )
        .slice()
        .sort((a, b) => a[0].localeCompare(b[0]))
    );
    expect(organizations.every((org) => org.userJoinedAt instanceof Date && org.orgAuthMethod === "")).toBe(true);
    expect(stranger).toEqual([]);
  });

  test("should list the enforcing roots of active accepted or status-less memberships held directly or through a group", async () => {
    // Setup
    const { organizationsService, user, subOf, member, groupWith } = await arrange();
    const [direct, statusless, viaGroup, inactive, invited, loose] = await Promise.all(
      [true, true, true, true, true, false].map((enforceMfa) => h.factories.organization({ enforceMfa }))
    );
    const viaGroupSub = await subOf(viaGroup.id);
    const inactiveGroupSub = await subOf(inactive.id);
    const group = await groupWith(viaGroup.id, user.id, false);
    await member(direct.id, { actorUserId: user.id }, { status: OrgMembershipStatus.Accepted });
    await member(statusless.id, { actorUserId: user.id }, { roles: [] });
    await member(viaGroupSub.id, { actorGroupId: group }, { status: OrgMembershipStatus.Accepted });
    await member(inactiveGroupSub.id, { actorGroupId: group }, { isActive: false });
    await member(inactive.id, { actorUserId: user.id }, { status: OrgMembershipStatus.Accepted, isActive: false });
    await member(invited.id, { actorUserId: user.id }, { status: OrgMembershipStatus.Invited });
    await member(loose.id, { actorUserId: user.id }, { status: OrgMembershipStatus.Accepted });

    // Action
    const enforcing = await organizationsService.listMfaEnforcingOrgs(user.id);

    // Assert
    expect(enforcing.map((org) => org.id).sort()).toEqual([direct.id, statusless.id, viaGroup.id].sort());
  });
});
