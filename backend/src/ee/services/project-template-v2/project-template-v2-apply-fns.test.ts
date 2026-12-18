import { packRules } from "@casl/ability/extra";

import { planProjectTemplateApply, TProjectApplyAccess, TProjectApplyState } from "./project-template-v2-apply-fns";
import { TProjectTemplateV2Definition } from "./project-template-v2-types";

const ENV_ITEM = "item-env-dev";
const ROLE_ITEM = "item-role-deployer";
const USER_ITEM = "item-user-ada";
const GROUP_ITEM = "item-group-platform";
const IDENTITY_ITEM = "item-identity-deployer";

const readSecrets = [{ subject: "secrets", action: ["read"] }];

const definition = (overrides: Partial<TProjectTemplateV2Definition> = {}): TProjectTemplateV2Definition => ({
  environments: { strict: false, items: [{ id: ENV_ITEM, name: "Development", slug: "dev", position: 1 }] },
  roles: { strict: false, items: [] },
  users: { strict: false, items: [] },
  groups: { strict: false, items: [] },
  identities: { strict: false, items: [] },
  ...overrides
});

const emptyState = (overrides: Partial<TProjectApplyState> = {}): TProjectApplyState => ({
  environments: [],
  roles: [],
  memberships: [{ id: "m-admin", actorType: "user", actorId: "admin", permanentRoles: ["admin"], temporaryRoles: [] }],
  identities: [],
  links: [],
  ...overrides
});

const access: TProjectApplyAccess = {
  userIds: new Set(["admin", "ada"]),
  identityIds: new Set(["identity-org"]),
  groupIds: new Set(["group-platform"])
};

const plan = (def: TProjectTemplateV2Definition, state: TProjectApplyState, limit: number | null = null) =>
  planProjectTemplateApply({
    definition: def,
    withEnvironments: true,
    state,
    access,
    limits: { exceedsEnvironmentLimit: (count) => limit !== null && count > limit, environmentLimit: limit }
  });

describe("planProjectTemplateApply", () => {
  test("creates a template environment the project doesn't have", () => {
    const result = plan(definition(), emptyState());

    expect(result.operations).toEqual([
      { type: "create-environment", templateItemId: ENV_ITEM, name: "Development", slug: "dev" }
    ]);
    expect(result.environmentPositions).toEqual([{ templateItemId: ENV_ITEM, position: 1 }]);
    expect(result.problems).toEqual([]);
  });

  test("updates a linked environment and leaves an unchanged one alone", () => {
    const state = emptyState({
      environments: [{ id: "env-1", name: "Dev", slug: "dev", position: 1, isDeleted: false }],
      links: [{ id: "link-1", resourceType: "environment", resourceId: "env-1", templateItemId: ENV_ITEM }]
    });

    expect(plan(definition(), state).operations).toEqual([
      {
        type: "update-environment",
        environmentId: "env-1",
        name: "Development",
        adopt: false,
        templateItemId: ENV_ITEM
      }
    ]);
    expect(
      plan(definition(), {
        ...state,
        environments: [{ id: "env-1", name: "Development", slug: "dev", position: 1, isDeleted: false }]
      }).operations
    ).toEqual([]);
  });

  test("adopts the project's own environment with the same slug", () => {
    const state = emptyState({
      environments: [{ id: "env-own", name: "dev env", slug: "dev", position: 1, isDeleted: false }]
    });

    expect(plan(definition(), state).operations).toEqual([
      {
        type: "update-environment",
        environmentId: "env-own",
        name: "Development",
        adopt: true,
        templateItemId: ENV_ITEM
      }
    ]);
  });

  test("puts template environments first and soft-deleted ones last", () => {
    const state = emptyState({
      environments: [
        { id: "env-own", name: "QA", slug: "qa", position: 1, isDeleted: false },
        { id: "env-gone", name: "Old", slug: "old", position: 2, isDeleted: true },
        { id: "env-dev", name: "Development", slug: "dev", position: 3, isDeleted: false }
      ],
      links: [{ id: "link-1", resourceType: "environment", resourceId: "env-dev", templateItemId: ENV_ITEM }]
    });

    expect(plan(definition(), state).environmentPositions).toEqual([
      { environmentId: "env-dev", position: 1 },
      { environmentId: "env-own", position: 2 },
      { environmentId: "env-gone", position: 3 }
    ]);
  });

  test("refuses a template slug held by an environment waiting to be removed", () => {
    const state = emptyState({
      environments: [{ id: "env-gone", name: "Development", slug: "dev", position: 1, isDeleted: true }]
    });

    expect(plan(definition(), state).problems).toEqual([
      'Environment "dev" was deleted in this project and is waiting to be removed. Restore it or delete it permanently, then apply again.'
    ]);
  });

  test("refuses going over the plan's environment limit", () => {
    const state = emptyState({
      environments: [{ id: "env-own", name: "QA", slug: "qa", position: 1, isDeleted: false }]
    });

    expect(plan(definition(), state, 1).problems).toEqual([
      "This project would have 2 environments, more than the 1 your plan allows. Remove environments from the project or the template, or upgrade your plan."
    ]);
  });

  test("still applies other changes to a project already past the environment limit", () => {
    const state = emptyState({
      environments: [
        { id: "env-dev", name: "Dev", slug: "dev", position: 1, isDeleted: false },
        { id: "env-own", name: "QA", slug: "qa", position: 2, isDeleted: false }
      ]
    });

    const result = plan(definition(), state, 1);

    expect(result.problems).toEqual([]);
    expect(result.operations).toContainEqual(
      expect.objectContaining({ type: "update-environment", environmentId: "env-dev" })
    );
  });

  test("unlinks an item removed from the template and drops a link to a deleted resource", () => {
    const state = emptyState({
      environments: [{ id: "env-1", name: "Development", slug: "dev", position: 1, isDeleted: false }],
      links: [
        { id: "link-env", resourceType: "environment", resourceId: "env-1", templateItemId: "item-removed" },
        { id: "link-gone", resourceType: "role", resourceId: "role-deleted", templateItemId: ROLE_ITEM }
      ]
    });

    const { operations } = plan(definition({ environments: { strict: false, items: [] } }), state);

    expect(operations).toEqual([
      { type: "unlink", linkId: "link-env", resourceType: "environment", resourceId: "env-1" },
      { type: "drop-link", linkId: "link-gone" }
    ]);
  });

  test("creates, adopts and updates roles by comparing packed permissions", () => {
    const role = { id: ROLE_ITEM, name: "Deployer", slug: "deployer", permissions: readSecrets as never[] };
    const roles = { strict: false, items: [role] };
    const packed = packRules(readSecrets as Parameters<typeof packRules>[0]);

    expect(plan(definition({ roles }), emptyState()).operations).toContainEqual({
      type: "create-role",
      templateItemId: ROLE_ITEM,
      name: "Deployer",
      slug: "deployer",
      permissions: packed
    });
    expect(
      plan(
        definition({ roles }),
        emptyState({ roles: [{ id: "r-own", name: "Deploy", slug: "deployer", permissions: [] }] })
      ).operations
    ).toContainEqual(expect.objectContaining({ type: "update-role", roleId: "r-own", adopt: true }));
    expect(
      plan(
        definition({ roles }),
        emptyState({
          roles: [{ id: "r-1", name: "Deployer", slug: "deployer", permissions: packed }],
          links: [{ id: "link-r", resourceType: "role", resourceId: "r-1", templateItemId: ROLE_ITEM }]
        })
      ).operations.filter((operation) => operation.type === "update-role")
    ).toEqual([]);
  });

  test("adds a missing member and replaces only the permanent roles of an adopted one", () => {
    const users = { strict: false, items: [{ id: USER_ITEM, userId: "ada", roles: ["viewer"] }] };
    const temporary = { role: "admin", temporaryRange: "1h", temporaryAccessStartTime: new Date("2026-12-01") };

    expect(plan(definition({ users }), emptyState()).operations).toContainEqual({
      type: "add-member",
      templateItemId: USER_ITEM,
      actorType: "user",
      actorId: "ada",
      roles: ["viewer"]
    });

    const state = emptyState({
      memberships: [
        { id: "m-admin", actorType: "user", actorId: "admin", permanentRoles: ["admin"], temporaryRoles: [] },
        { id: "m-ada", actorType: "user", actorId: "ada", permanentRoles: ["member"], temporaryRoles: [temporary] }
      ]
    });
    expect(plan(definition({ users }), state).operations).toContainEqual({
      type: "change-member",
      membershipId: "m-ada",
      templateItemId: USER_ITEM,
      roles: ["viewer"],
      temporaryRoles: [temporary],
      adopt: true
    });
  });

  test("lets go of a link to another actor's membership instead of changing it", () => {
    const users = { strict: false, items: [{ id: USER_ITEM, userId: "ada", roles: ["admin"] }] };
    const state = emptyState({
      memberships: [
        { id: "m-admin", actorType: "user", actorId: "admin", permanentRoles: ["admin"], temporaryRoles: [] },
        { id: "m-alice", actorType: "user", actorId: "alice", permanentRoles: ["no-access"], temporaryRoles: [] }
      ],
      links: [{ id: "link-user", templateItemId: USER_ITEM, resourceType: "membership", resourceId: "m-alice" }]
    });

    const { operations } = plan(definition({ users }), state);

    expect(operations).toContainEqual({
      type: "unlink",
      linkId: "link-user",
      resourceType: "membership",
      resourceId: "m-alice"
    });
    expect(operations).toContainEqual({
      type: "add-member",
      templateItemId: USER_ITEM,
      actorType: "user",
      actorId: "ada",
      roles: ["admin"]
    });
    expect(operations.some((operation) => operation.type === "change-member")).toBe(false);
  });

  test("skips members that can't join and warns about them", () => {
    const users = { strict: false, items: [{ id: USER_ITEM, userId: "left", roles: ["viewer"] }] };
    const groups = { strict: false, items: [{ id: GROUP_ITEM, groupId: "group-gone", roles: ["viewer"] }] };

    const result = plan(definition({ users, groups }), emptyState());

    expect(result.operations.filter((operation) => operation.type === "add-member")).toEqual([]);
    expect(result.warnings).toHaveLength(2);
  });

  test("creates a project-managed identity, or adopts the project's own identity with that name", () => {
    const identities = {
      strict: false,
      items: [{ id: IDENTITY_ITEM, identityId: null, identityName: "deployer", roles: ["viewer"] }]
    };

    expect(plan(definition({ identities }), emptyState()).operations).toContainEqual({
      type: "create-identity",
      templateItemId: IDENTITY_ITEM,
      name: "deployer",
      roles: ["viewer"]
    });

    const state = emptyState({
      identities: [{ id: "identity-own", name: "deployer" }],
      memberships: [
        { id: "m-admin", actorType: "user", actorId: "admin", permanentRoles: ["admin"], temporaryRoles: [] },
        { id: "m-own", actorType: "identity", actorId: "identity-own", permanentRoles: ["member"], temporaryRoles: [] }
      ]
    });
    expect(plan(definition({ identities }), state).operations).toContainEqual(
      expect.objectContaining({
        type: "update-identity",
        identityId: "identity-own",
        membershipId: "m-own",
        adopt: true
      })
    );
  });

  test("refuses a plan that leaves the project without an admin", () => {
    const users = { strict: false, items: [{ id: USER_ITEM, userId: "admin", roles: ["viewer"] }] };

    expect(plan(definition({ users }), emptyState()).problems).toEqual([
      "Applying would leave this project without an admin. Give someone admin in the template."
    ]);
  });

  test("plans nothing for environments on a project type without them", () => {
    const result = planProjectTemplateApply({
      definition: definition(),
      withEnvironments: false,
      state: emptyState(),
      access,
      limits: { exceedsEnvironmentLimit: () => false, environmentLimit: null }
    });

    expect(result.operations).toEqual([]);
    expect(result.environmentPositions).toEqual([]);
  });
});
