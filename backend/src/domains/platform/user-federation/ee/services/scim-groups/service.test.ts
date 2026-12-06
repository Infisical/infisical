import { randomUUID } from "node:crypto";

import { OrgMembershipRole, OrgMembershipStatus } from "@app/db/schemas";
import { ReadFrom } from "@app/domains/lib/data-access";
import {
  EntityNotFoundError,
  PermissionDeniedError,
  RuleViolationError,
  StateConflictError
} from "@app/domains/lib/errors";

import { ScimEventType } from "../../models/scim-event";
import { buildScim, SCIM_ORG_ID, SCIM_SUB_ORG_ID } from "../../testing/build-scim";

vi.mock("@app/lib/logger", () => ({
  logger: { info: vi.fn(), error: vi.fn(), warn: vi.fn(), debug: vi.fn() }
}));

const OTHER_ORG_ID = "0e9d8c7b-6a5f-4e3d-8c2b-1a0f9e8d7c6b";

const scimRefusal = (kind: new (...args: never[]) => Error, message: string, scimType?: string): unknown =>
  expect.objectContaining({
    constructor: kind,
    message,
    details: { scim: true, ...(scimType ? { scimType } : {}) }
  });

// The org's group, with a member in it and one who isn't.
const setup = () => {
  const scim = buildScim();
  const ada = scim.seedMember({ email: "ada@example.com", firstName: "Ada", lastName: "Lovelace" });
  const bob = scim.seedMember({ email: "bob@example.com", firstName: "Bob", lastName: null });
  const group = scim.seedGroup({ name: "Eng", userIds: [ada.user.id] });
  return { scim, ada, bob, group };
};

describe("ScimGroupService.listGroups", () => {
  test("should list the org's groups with their members and record the read", async () => {
    // Setup
    const { scim, ada, group } = setup();
    scim.seedGroup({ orgId: OTHER_ORG_ID, name: "Elsewhere" });

    // Action
    const list = await scim.scimGroupService.listGroups({ orgId: SCIM_ORG_ID, startIndex: 1, limit: 20 });

    // Assert
    expect(list).toEqual({
      schemas: ["urn:ietf:params:scim:api:messages:2.0:ListResponse"],
      Resources: [
        {
          schemas: ["urn:ietf:params:scim:schemas:core:2.0:Group"],
          id: group.id,
          displayName: "Eng",
          members: [{ value: ada.membership.id, display: "Ada Lovelace" }],
          meta: { resourceType: "Group", created: group.createdAt, lastModified: group.updatedAt }
        }
      ],
      itemsPerPage: 1,
      startIndex: 1,
      totalResults: 1
    });
    expect(await scim.events()).toEqual([
      { eventType: ScimEventType.LIST_GROUPS, event: { numberOfGroups: 1, filter: undefined } }
    ]);
  });

  test("should page groups in id order", async () => {
    // Setup
    const scim = buildScim();
    const groups = ["A", "B", "C"].map((name) => scim.seedGroup({ name }));
    const [, second] = [...groups].sort((a, b) => a.id.localeCompare(b.id));

    // Action
    const page = await scim.scimGroupService.listGroups({ orgId: SCIM_ORG_ID, startIndex: 2, limit: 1 });

    // Assert
    expect(page).toMatchObject({ totalResults: 3, itemsPerPage: 1, Resources: [{ id: second.id }] });
  });

  test("should leave members out, and record nothing, when they are excluded", async () => {
    // Setup
    const { scim, group } = setup();

    // Action
    const list = await scim.scimGroupService.listGroups({
      orgId: SCIM_ORG_ID,
      startIndex: 1,
      limit: 20,
      isMembersExcluded: true
    });

    // Assert
    expect(list.Resources).toMatchObject([{ id: group.id, members: [] }]);
    expect(await scim.events()).toEqual([]);
  });

  test("should filter by display name, and answer an id filter that is not an id with an empty list", async () => {
    // Setup
    const { scim, group } = setup();
    scim.seedGroup({ name: "Ops" });

    // Action
    const byName = await scim.scimGroupService.listGroups({
      orgId: SCIM_ORG_ID,
      startIndex: 1,
      limit: 20,
      filter: 'displayName eq "Eng"'
    });
    const byBadId = await scim.scimGroupService.listGroups({
      orgId: SCIM_ORG_ID,
      startIndex: 1,
      limit: 20,
      filter: 'id eq "not-a-uuid"'
    });

    // Assert
    expect(byName.Resources.map((resource) => resource.id)).toEqual([group.id]);
    expect(byBadId).toMatchObject({ Resources: [], totalResults: 0, itemsPerPage: 0, startIndex: 1 });
    expect((await scim.events()).map((event) => event.event)).toEqual([
      { numberOfGroups: 1, filter: 'displayName eq "Eng"' }
    ]);
  });

  test("should refuse a filter groups do not support as invalidFilter", async () => {
    // Setup
    const { scim } = setup();

    // Action
    const result = scim.scimGroupService.listGroups({
      orgId: SCIM_ORG_ID,
      startIndex: 1,
      limit: 20,
      filter: 'externalId eq "x"'
    });

    // Assert
    await expect(result).rejects.toEqual(
      scimRefusal(
        RuleViolationError,
        `The filter 'externalId eq "x"' is not supported. Groups can be filtered by 'displayName eq "<name>"' or 'id eq "<id>"'.`,
        "invalidFilter"
      )
    );
  });

  test("should list a sub-org's groups, and refuse a missing org or one with SCIM off", async () => {
    // Setup
    const scim = buildScim();
    scim.seedGroup({ orgId: SCIM_SUB_ORG_ID, name: "Sub" });
    scim.organizationsService.missing.add(OTHER_ORG_ID);
    const scimOff = randomUUID();
    scim.organizationsService.orgRows.set(scimOff, { scimEnabled: false });

    // Action
    const subOrg = await scim.scimGroupService.listGroups({ orgId: SCIM_SUB_ORG_ID, startIndex: 1, limit: 20 });
    const missing = scim.scimGroupService.listGroups({ orgId: OTHER_ORG_ID, startIndex: 1, limit: 20 });
    const disabled = scim.scimGroupService.listGroups({ orgId: scimOff, startIndex: 1, limit: 20 });

    // Assert
    expect(subOrg.Resources.map((resource) => resource.displayName)).toEqual(["Sub"]);
    await expect(missing).rejects.toEqual(scimRefusal(EntityNotFoundError, "Organization Not Found"));
    await expect(disabled).rejects.toEqual(scimRefusal(PermissionDeniedError, "SCIM is disabled for the organization"));
  });
});

describe("ScimGroupService.getGroup", () => {
  test("should return the group with its members and record the read", async () => {
    // Setup
    const { scim, ada, group } = setup();

    // Action
    const result = await scim.scimGroupService.getGroup({ orgId: SCIM_ORG_ID, groupId: group.id });

    // Assert
    expect(result).toMatchObject({
      id: group.id,
      displayName: "Eng",
      members: [{ value: ada.membership.id, display: "Ada Lovelace" }]
    });
    expect(await scim.events()).toEqual([
      { eventType: ScimEventType.GET_GROUP, event: { groupName: "Eng", numberOfMembers: 1 } }
    ]);
  });

  test("should drop the members key entirely when members are excluded", async () => {
    // Setup
    const { scim, group } = setup();

    // Action
    const result = await scim.scimGroupService.getGroup({
      orgId: SCIM_ORG_ID,
      groupId: group.id,
      isMembersExcluded: true
    });

    // Assert
    expect(result).not.toHaveProperty("members");
    expect(result).toMatchObject({ id: group.id, displayName: "Eng" });
    expect(await scim.events()).toEqual([{ eventType: ScimEventType.GET_GROUP, event: { groupName: "Eng" } }]);
  });

  test("should refuse another org's group, and an id that is not an id, as not found", async () => {
    // Setup
    const scim = buildScim();
    const elsewhere = scim.seedGroup({ orgId: OTHER_ORG_ID, name: "Elsewhere" });

    // Action
    const otherOrg = scim.scimGroupService.getGroup({ orgId: SCIM_ORG_ID, groupId: elsewhere.id });
    const notAnId = scim.scimGroupService.getGroup({ orgId: SCIM_ORG_ID, groupId: "not-a-uuid" });

    // Assert
    await expect(otherOrg).rejects.toEqual(scimRefusal(EntityNotFoundError, "Group Not Found"));
    await expect(notAnId).rejects.toEqual(scimRefusal(EntityNotFoundError, "Group Not Found"));
  });
});

describe("ScimGroupService.createGroup", () => {
  test("should create the group with no org access and add the members that belong to the org", async () => {
    // Setup
    const { scim, bob } = setup();
    const outsider = scim.seedMember({ orgId: OTHER_ORG_ID, email: "eve@example.com" });

    // Action
    const result = await scim.scimGroupService.createGroup({
      orgId: SCIM_ORG_ID,
      displayName: "Ops",
      members: [{ value: bob.membership.id }, { value: outsider.membership.id }]
    });

    // Assert
    const created = scim.directory.state.groups.find((group) => group.name === "Ops")!;
    expect(created.slug).toMatch(/^ops-[a-z0-9-]+$/);
    expect(scim.groupRoles.get(created.id)).toEqual({ slug: OrgMembershipRole.NoAccess, customRoleId: null });
    expect(scim.groupMemberUserIds(created.id)).toEqual([bob.user.id]);
    expect(scim.groupChanges).toEqual([
      {
        kind: "add",
        change: {
          group: { id: created.id, orgId: SCIM_ORG_ID, rootOrgId: SCIM_ORG_ID, slug: created.slug },
          userIds: [bob.user.id],
          strict: false
        }
      }
    ]);
    expect(result).toMatchObject({
      id: created.id,
      displayName: "Ops",
      members: [{ value: bob.membership.id, display: "Bob null" }]
    });
    expect(await scim.events()).toEqual([
      { eventType: ScimEventType.CREATE_GROUP, event: { groupName: "Ops", numberOfMembers: 1 } }
    ]);
  });

  test("should read the members it added, and their names, from the primary after the commit", async () => {
    // Setup
    const { scim, bob } = setup();
    scim.directory.reads.length = 0;

    // Action
    await scim.scimGroupService.createGroup({
      orgId: SCIM_ORG_ID,
      displayName: "Ops",
      members: [{ value: bob.membership.id }]
    });

    // Assert
    expect(scim.directory.reads.filter((read) => !read.inTransaction)).toEqual([
      { method: "getMembersByActors", inTransaction: false, readFrom: ReadFrom.Primary },
      { method: "listUsersByIds", inTransaction: false, readFrom: ReadFrom.Primary }
    ]);
  });

  test("should leave a ghost user out of the members it shows", async () => {
    // Setup
    const { scim, bob } = setup();
    const ghost = scim.seedMember({ email: "ghost@example.com", isGhost: true });

    // Action
    const result = await scim.scimGroupService.createGroup({
      orgId: SCIM_ORG_ID,
      displayName: "Ops",
      members: [{ value: bob.membership.id }, { value: ghost.membership.id }]
    });

    // Assert
    expect(result.members).toEqual([{ value: bob.membership.id, display: "Bob null" }]);
    expect(await scim.events()).toEqual([
      { eventType: ScimEventType.CREATE_GROUP, event: { groupName: "Ops", numberOfMembers: 1 } }
    ]);
  });

  test("should give invited members the role the org maps the group to, leaving accepted members alone", async () => {
    // Setup
    const { scim, ada } = setup();
    const invited = scim.seedMember({ email: "ivy@example.com", status: OrgMembershipStatus.Invited });
    const customRoleId = randomUUID();
    await scim.seedRoleMapping(SCIM_ORG_ID, [{ groupName: "Ops", role: "custom", roleId: customRoleId }]);

    // Action
    await scim.scimGroupService.createGroup({
      orgId: SCIM_ORG_ID,
      displayName: "Ops",
      members: [{ value: ada.membership.id }, { value: invited.membership.id }]
    });

    // Assert
    expect(scim.directory.state.memberships.find((row) => row.id === invited.membership.id)).toMatchObject({
      role: "custom",
      customRoleId
    });
    expect(scim.directory.state.memberships.find((row) => row.id === ada.membership.id)).toMatchObject({
      role: "member",
      customRoleId: null
    });
  });

  test("should lock member changes on the root org for a sub-org's group", async () => {
    // Setup
    const scim = buildScim();
    const member = scim.seedMember({ orgId: SCIM_SUB_ORG_ID, email: "ada@example.com" });

    // Action
    await scim.scimGroupService.createGroup({
      orgId: SCIM_SUB_ORG_ID,
      displayName: "Sub",
      members: [{ value: member.membership.id }]
    });

    // Assert
    expect(scim.groupChanges[0].change.group).toMatchObject({ orgId: SCIM_SUB_ORG_ID, rootOrgId: SCIM_ORG_ID });
  });

  test("should refuse a name another group of the org uses, creating nothing", async () => {
    // Setup
    const { scim } = setup();

    // Action
    const result = scim.scimGroupService.createGroup({ orgId: SCIM_ORG_ID, displayName: "Eng" });

    // Assert
    await expect(result).rejects.toEqual(
      scimRefusal(StateConflictError, "Group with name 'Eng' already exists in the organization")
    );
    expect(scim.directory.state.groups).toHaveLength(1);
    expect(await scim.events()).toEqual([]);
  });

  test("should refuse a plan without groups in the house error body", async () => {
    // Setup
    const { scim } = setup();
    scim.licenseService.setPlan(SCIM_ORG_ID, { groups: false });

    // Action
    const result = scim.scimGroupService.createGroup({ orgId: SCIM_ORG_ID, displayName: "Ops" });

    // Assert
    await expect(result).rejects.toThrow(
      new RuleViolationError({
        message: "Failed to create a SCIM group due to plan restriction. Upgrade plan to create a SCIM group."
      })
    );
    await expect(result).rejects.not.toHaveProperty("details.scim");
  });
});

describe("ScimGroupService.replaceGroup", () => {
  test("should make the members exactly the ones given, answering with the members applied", async () => {
    // Setup
    const { scim, ada, bob, group } = setup();
    const outsider = scim.seedMember({ orgId: OTHER_ORG_ID, email: "eve@example.com" });

    // Action
    const result = await scim.scimGroupService.replaceGroup({
      orgId: SCIM_ORG_ID,
      groupId: group.id,
      displayName: "Eng",
      members: [{ value: bob.membership.id }, { value: outsider.membership.id }]
    });

    // Assert
    expect(scim.groupMemberUserIds(group.id)).toEqual([bob.user.id]);
    expect(
      scim.groupChanges.map(({ kind, change }) => ({ kind, userIds: change.userIds, strict: change.strict }))
    ).toEqual([
      { kind: "add", userIds: [bob.user.id], strict: false },
      { kind: "remove", userIds: [ada.user.id], strict: false }
    ]);
    expect(result).toMatchObject({ id: group.id, members: [{ value: bob.membership.id, display: "Bob " }] });
    expect(await scim.events()).toEqual([
      { eventType: ScimEventType.REPLACE_GROUP, event: { groupName: "Eng", numberOfMembers: 1 } }
    ]);
  });

  test("should decide the adds and removes on reads inside its transaction", async () => {
    // Setup
    const { scim, bob, group } = setup();
    scim.directory.reads.length = 0;

    // Action
    await scim.scimGroupService.replaceGroup({
      orgId: SCIM_ORG_ID,
      groupId: group.id,
      displayName: "Eng",
      members: [{ value: bob.membership.id }]
    });

    // Assert
    expect(scim.directory.reads.filter((read) => !read.inTransaction)).toEqual([]);
    expect(scim.directory.reads.map((read) => read.method)).toEqual(
      expect.arrayContaining(["findOwnGroup", "findMembersByIds", "listUserIds"])
    );
  });

  test("should rename the group and the role mapping that names it, then map invited members by the new name", async () => {
    // Setup
    const { scim, group } = setup();
    const invited = scim.seedMember({ email: "ivy@example.com", status: OrgMembershipStatus.Invited });
    await scim.seedRoleMapping(SCIM_ORG_ID, [{ groupName: "Eng", role: OrgMembershipRole.Admin, roleId: null }]);

    // Action
    const result = await scim.scimGroupService.replaceGroup({
      orgId: SCIM_ORG_ID,
      groupId: group.id,
      displayName: "Engineering",
      members: [{ value: invited.membership.id }]
    });

    // Assert
    expect(result.displayName).toBe("Engineering");
    expect((await scim.externalGroupRoleMappingStore.findByOrgId(SCIM_ORG_ID)).mappings).toEqual([
      { groupName: "Engineering", role: OrgMembershipRole.Admin, roleId: null }
    ]);
    expect(scim.directory.state.memberships.find((row) => row.id === invited.membership.id)).toMatchObject({
      role: OrgMembershipRole.Admin
    });
  });

  test("should refuse a name another group uses as a uniqueness conflict, changing nothing", async () => {
    // Setup
    const { scim, bob, group } = setup();
    scim.seedGroup({ name: "Ops" });

    // Action
    const result = scim.scimGroupService.replaceGroup({
      orgId: SCIM_ORG_ID,
      groupId: group.id,
      displayName: "Ops",
      members: [{ value: bob.membership.id }]
    });

    // Assert
    await expect(result).rejects.toEqual(
      scimRefusal(StateConflictError, "Group with name 'Ops' already exists in the organization", "uniqueness")
    );
    expect(scim.directory.state.groups.find((row) => row.id === group.id)?.name).toBe("Eng");
    expect(scim.groupMemberUserIds(group.id)).not.toContain(bob.user.id);
    expect(await scim.events()).toEqual([]);
  });

  test("should refuse another org's group, or an id that is not an id, as not found", async () => {
    // Setup
    const scim = buildScim();
    const elsewhere = scim.seedGroup({ orgId: OTHER_ORG_ID, name: "Elsewhere" });

    // Action
    const otherOrg = scim.scimGroupService.replaceGroup({
      orgId: SCIM_ORG_ID,
      groupId: elsewhere.id,
      displayName: "Elsewhere",
      members: []
    });
    const notAnId = scim.scimGroupService.replaceGroup({
      orgId: SCIM_ORG_ID,
      groupId: "not-a-uuid",
      displayName: "x",
      members: []
    });

    // Assert
    await expect(otherOrg).rejects.toEqual(scimRefusal(EntityNotFoundError, "Group Not Found"));
    await expect(notAnId).rejects.toEqual(scimRefusal(EntityNotFoundError, "Group Not Found"));
  });

  test("should refuse a plan without groups before reading the org", async () => {
    // Setup
    const { scim, group } = setup();
    scim.licenseService.setPlan(SCIM_ORG_ID, { groups: false });

    // Action
    const result = scim.scimGroupService.replaceGroup({
      orgId: SCIM_ORG_ID,
      groupId: group.id,
      displayName: "Eng",
      members: []
    });

    // Assert
    await expect(result).rejects.toThrow(
      "Failed to update SCIM group due to plan restriction. Upgrade plan to update SCIM group."
    );
  });
});

describe("ScimGroupService.patchGroup", () => {
  test("should apply the operations to the group's current state", async () => {
    // Setup
    const { scim, ada, bob, group } = setup();

    // Action
    const result = await scim.scimGroupService.patchGroup({
      orgId: SCIM_ORG_ID,
      groupId: group.id,
      operations: [
        { op: "add", path: "members", value: [{ value: bob.membership.id }] },
        { op: "remove", path: `members[value eq "${ada.membership.id}"]` },
        { op: "replace", path: "displayName", value: "Engineering" }
      ]
    });

    // Assert
    expect(scim.groupMemberUserIds(group.id)).toEqual([bob.user.id]);
    expect(scim.directory.state.groups.find((row) => row.id === group.id)?.name).toBe("Engineering");
    expect(result).toMatchObject({
      id: group.id,
      displayName: "Engineering",
      members: [{ value: bob.membership.id, display: "Bob " }]
    });
    expect(await scim.events()).toEqual([
      { eventType: ScimEventType.UPDATE_GROUP, event: { groupName: "Engineering", numberOfMembers: 1 } }
    ]);
  });

  test("should read the group and decide its members inside its transaction", async () => {
    // Setup
    const { scim, bob, group } = setup();
    scim.directory.reads.length = 0;

    // Action
    await scim.scimGroupService.patchGroup({
      orgId: SCIM_ORG_ID,
      groupId: group.id,
      operations: [{ op: "add", path: "members", value: [{ value: bob.membership.id }] }]
    });

    // Assert
    expect(scim.directory.reads.filter((read) => !read.inTransaction)).toEqual([]);
    expect(scim.groupChanges.map((change) => change.change.strict)).toEqual([false]);
  });

  test.each([
    ["removing the only member by filter", (membershipId: string) => `members[value eq "${membershipId}"]`],
    ["removing members with no value", () => "members"]
  ])("should empty the group when %s", async (_case, pathOf) => {
    // Setup
    const { scim, ada, group } = setup();

    // Action
    const result = await scim.scimGroupService.patchGroup({
      orgId: SCIM_ORG_ID,
      groupId: group.id,
      operations: [{ op: "remove", path: pathOf(ada.membership.id) }]
    });

    // Assert
    expect(scim.groupMemberUserIds(group.id)).toEqual([]);
    expect(result).toMatchObject({ id: group.id, displayName: "Eng", members: [] });
    expect(await scim.events()).toEqual([
      { eventType: ScimEventType.UPDATE_GROUP, event: { groupName: "Eng", numberOfMembers: 0 } }
    ]);
  });

  test("should refuse an operation that does not apply in the SCIM body, changing nothing", async () => {
    // Setup
    const { scim, ada, group } = setup();

    // Action
    const result = scim.scimGroupService.patchGroup({
      orgId: SCIM_ORG_ID,
      groupId: group.id,
      operations: [{ op: "replace", path: "members[", value: "x" }]
    });

    // Assert
    await expect(result).rejects.toMatchObject({ details: { scim: true, scimType: "invalidSyntax" } });
    expect(scim.groupMemberUserIds(group.id)).toEqual([ada.user.id]);
    expect(await scim.events()).toEqual([]);
  });

  test("should refuse a group that is not the org's as not found", async () => {
    // Setup
    const { scim } = setup();

    // Action
    const result = scim.scimGroupService.patchGroup({ orgId: SCIM_ORG_ID, groupId: randomUUID(), operations: [] });

    // Assert
    await expect(result).rejects.toEqual(scimRefusal(EntityNotFoundError, "Group Not Found"));
  });
});
