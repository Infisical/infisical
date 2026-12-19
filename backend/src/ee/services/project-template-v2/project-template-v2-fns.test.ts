import { normalizeProjectTemplateV2Request, resolveProjectTemplateV2 } from "./project-template-v2-fns";
import { TProjectTemplateV2Definition, TProjectTemplateV2Input } from "./project-template-v2-types";

const ENV_ID = "6f1d1d36-5b8f-4a43-9a4e-2f3a8f6d1a01";
const ROLE_ID = "6f1d1d36-5b8f-4a43-9a4e-2f3a8f6d1a02";
const USER_ITEM_ID = "6f1d1d36-5b8f-4a43-9a4e-2f3a8f6d1a03";
const UNKNOWN_ID = "6f1d1d36-5b8f-4a43-9a4e-2f3a8f6d1aff";

const template = (
  overrides: Partial<TProjectTemplateV2Input["accessControl"]> & {
    environments?: TProjectTemplateV2Input["environments"];
  } = {}
): TProjectTemplateV2Input => ({
  environments: overrides.environments ?? {
    strict: false,
    items: [{ name: "Development", slug: "dev", position: 1 }]
  },
  accessControl: {
    roles: overrides.roles ?? { strict: false, items: [] },
    users: overrides.users ?? { strict: false, items: [] },
    groups: overrides.groups ?? { strict: false, items: [] },
    identities: overrides.identities ?? { strict: false, items: [] }
  }
});

const previous: TProjectTemplateV2Definition = {
  environments: { strict: false, items: [{ id: ENV_ID, name: "Development", slug: "dev", position: 1 }] },
  roles: { strict: false, items: [{ id: ROLE_ID, name: "Deployer", slug: "deployer", permissions: [] }] },
  users: { strict: false, items: [{ id: USER_ITEM_ID, userId: "user-1", roles: ["deployer"] }] },
  groups: { strict: false, items: [] },
  identities: { strict: false, items: [] }
};

const resolve = (input: TProjectTemplateV2Input, options: { previous?: TProjectTemplateV2Definition } = {}) => {
  let nextId = 0;
  return resolveProjectTemplateV2({
    template: input,
    previous: options.previous,
    allowsEnvironments: true,
    builtInRoleSlugs: ["admin", "member", "viewer", "no-access"],
    orgUsers: [
      { userId: "user-1", username: "ada@example.com" },
      { userId: "user-bob-lower", username: "bob@example.com" },
      { userId: "user-bob-upper", username: "Bob@example.com" }
    ],
    orgGroupIdsBySlug: new Map([
      ["platform", ["group-1"]],
      ["shared", ["group-native", "group-linked"]]
    ]),
    orgIdentityIds: new Set(["identity-1"]),
    generateId: () => {
      nextId += 1;
      return `generated-${nextId}`;
    }
  });
};

describe("resolveProjectTemplateV2", () => {
  test("gives new items an id and keeps the id of existing ones", () => {
    const { problems, definition } = resolve(
      template({
        environments: {
          strict: false,
          items: [
            { id: ENV_ID, name: "Dev", slug: "dev", position: 1 },
            { name: "Production", slug: "prod", position: 2 }
          ]
        }
      }),
      { previous }
    );

    expect(problems).toEqual([]);
    expect(definition.environments.items.map((env) => env.id)).toEqual([ENV_ID, "generated-1"]);
  });

  test("refuses an id that isn't in the same section of the template", () => {
    const { problems } = resolve(
      template({
        environments: { strict: false, items: [{ id: ROLE_ID, name: "Dev", slug: "dev", position: 1 }] },
        roles: { strict: false, items: [{ id: UNKNOWN_ID, name: "Deployer", slug: "deployer", permissions: [] }] }
      }),
      { previous }
    );

    expect(problems).toEqual([
      `Environment ID "${ROLE_ID}" does not belong to this template.`,
      `Role ID "${UNKNOWN_ID}" does not belong to this template.`
    ]);
  });

  test("returns every problem in the template at once", () => {
    const { problems } = resolve(
      template({
        environments: {
          strict: false,
          items: [
            { name: "Dev", slug: "dev", position: 1 },
            { name: "Dev", slug: "dev", position: 3 }
          ]
        },
        roles: { strict: false, items: [{ name: "Admin", slug: "admin", permissions: [] }] },
        users: { strict: false, items: [{ username: "eve@example.com", roles: ["deployer"] }] },
        groups: { strict: false, items: [{ slug: "missing", roles: ["viewer"] }] },
        identities: { strict: false, items: [{ roles: ["viewer"] }] }
      })
    );

    expect(problems).toEqual([
      'Environment slug "dev" is used more than once.',
      'Environment name "Dev" is used more than once.',
      "Environment positions must be sequential, starting from 1.",
      'Role slug "admin" is reserved for a built-in role.',
      'Role name "Admin" is reserved for a built-in role.',
      'User "eve@example.com" is not a member of this organization.',
      'User "eve@example.com" has role "deployer", which is neither a built-in role nor a role in this template.',
      'Group "missing" does not exist in this organization.',
      "Each machine identity needs either an identityId or an identityName."
    ]);
  });

  test("drops a saved machine identity that has left the organization", () => {
    const IDENTITY_ITEM_ID = "6f1d1d36-5b8f-4a43-9a4e-2f3a8f6d1a04";
    const saved: TProjectTemplateV2Definition = {
      ...previous,
      identities: {
        strict: false,
        items: [{ id: IDENTITY_ITEM_ID, identityId: "identity-gone", identityName: null, roles: ["viewer"] }]
      }
    };

    const { problems, definition } = resolve(
      template({
        identities: {
          strict: false,
          items: [{ id: IDENTITY_ITEM_ID, identityId: "identity-gone", roles: ["viewer"] }]
        }
      }),
      { previous: saved }
    );

    expect(problems).toEqual([]);
    expect(definition.identities.items).toEqual([]);
  });

  test("refuses a machine identity the organization doesn't have and the template didn't hold", () => {
    const { problems } = resolve(
      template({ identities: { strict: false, items: [{ identityId: "identity-unknown", roles: ["viewer"] }] } }),
      { previous }
    );

    expect(problems).toEqual(['Machine identity "identity-unknown" does not exist in this organization.']);
  });

  test("lets members hold built-in roles and the template's own roles", () => {
    const { problems, definition } = resolve(
      template({
        roles: { strict: false, items: [{ name: "Deployer", slug: "deployer", permissions: [] }] },
        users: { strict: false, items: [{ username: "Ada@Example.com", roles: ["admin", "deployer"] }] },
        groups: { strict: false, items: [{ slug: "platform", roles: ["viewer"] }] }
      })
    );

    expect(problems).toEqual([]);
    expect(definition.users).toEqual({
      strict: false,
      items: [{ id: "generated-3", userId: "user-1", roles: ["admin", "deployer"] }]
    });
    expect(definition.groups.items).toEqual([{ id: "generated-4", groupId: "group-1", roles: ["viewer"] }]);
  });

  test("stores only the identity id for an existing identity and only the name for a new one", () => {
    const { problems, definition } = resolve(
      template({
        identities: {
          strict: false,
          items: [
            { identityId: "identity-1", identityName: "ignored", roles: ["viewer"] },
            { identityName: "ci-bot", roles: ["member"] }
          ]
        }
      })
    );

    expect(problems).toEqual([]);
    expect(definition.identities.items).toEqual([
      { id: "generated-2", identityId: "identity-1", identityName: null, roles: ["viewer"] },
      { id: "generated-3", identityId: null, identityName: "ci-bot", roles: ["member"] }
    ]);
  });

  test("refuses a slug change on a role a member still holds by its old slug", () => {
    const { problems } = resolve(
      template({
        roles: { strict: false, items: [{ id: ROLE_ID, name: "Deployer", slug: "deploy", permissions: [] }] },
        users: { strict: false, items: [{ id: USER_ITEM_ID, username: "ada@example.com", roles: ["deployer"] }] }
      }),
      { previous }
    );

    expect(problems).toContain(
      'Role "deployer" can\'t change its slug to "deploy" while users, groups or machine identities hold it.'
    );
  });

  test("allows a slug change on a role no one holds", () => {
    const { problems } = resolve(
      template({
        roles: { strict: false, items: [{ id: ROLE_ID, name: "Deployer", slug: "deploy", permissions: [] }] },
        users: { strict: false, items: [{ username: "ada@example.com", roles: ["viewer"] }] }
      }),
      { previous: { ...previous, users: { strict: false, items: [] } } }
    );

    expect(problems).toEqual([]);
  });

  test("refuses a slug change on a role a member holds even when the member moves to the new slug", () => {
    const { problems } = resolve(
      template({
        roles: { strict: false, items: [{ id: ROLE_ID, name: "Deployer", slug: "deploy", permissions: [] }] },
        users: { strict: false, items: [{ id: USER_ITEM_ID, username: "ada@example.com", roles: ["deploy"] }] }
      }),
      { previous }
    );

    expect(problems).toEqual([
      'Role "deployer" can\'t change its slug to "deploy" while users, groups or machine identities hold it.'
    ]);
  });

  test("allows removing a role together with the members holding it", () => {
    const { problems, definition } = resolve(template(), { previous });

    expect(problems).toEqual([]);
    expect(definition.roles.items).toEqual([]);
    expect(definition.users.items).toEqual([]);
  });

  test("picks the exact username when two accounts differ only in case", () => {
    const { problems, definition } = resolve(
      template({ users: { strict: false, items: [{ username: "Bob@example.com", roles: ["viewer"] }] } })
    );

    expect(problems).toEqual([]);
    expect(definition.users.items[0].userId).toBe("user-bob-upper");
  });

  test("refuses a username that only matches several accounts by case", () => {
    const { problems } = resolve(
      template({ users: { strict: false, items: [{ username: "BOB@example.com", roles: ["viewer"] }] } })
    );

    expect(problems).toEqual([
      'More than one member of this organization has the username "BOB@example.com" in different case. Send the exact username.'
    ]);
  });

  test("refuses adding a group by a slug more than one group in the org has", () => {
    const { problems } = resolve(
      template({ groups: { strict: false, items: [{ slug: "shared", roles: ["viewer"] }] } })
    );

    expect(problems).toEqual([
      'More than one group in this organization has the slug "shared", so it can\'t be added by slug. Rename one of them first.'
    ]);
  });

  test("keeps an existing item's group when another group shares its slug", () => {
    const GROUP_ITEM_ID = "6f1d1d36-5b8f-4a43-9a4e-2f3a8f6d1a04";
    const { problems, definition } = resolve(
      template({ groups: { strict: false, items: [{ id: GROUP_ITEM_ID, slug: "shared", roles: ["viewer"] }] } }),
      {
        previous: {
          ...previous,
          groups: { strict: false, items: [{ id: GROUP_ITEM_ID, groupId: "group-linked", roles: ["viewer"] }] }
        }
      }
    );

    expect(problems).toEqual([]);
    expect(definition.groups.items[0].groupId).toBe("group-linked");
  });

  test("refuses strict sections until strict mode is available", () => {
    const { problems } = resolve(
      template({
        environments: { strict: true, items: [] },
        groups: { strict: true, items: [] }
      })
    );

    expect(problems).toEqual(['Strict mode isn\'t available yet. Set "strict" to false on environments, groups.']);
  });

  test("refuses environments on a project type whose templates don't carry them", () => {
    const { problems } = resolveProjectTemplateV2({
      template: template(),
      allowsEnvironments: false,
      builtInRoleSlugs: ["admin"],
      orgUsers: [],
      orgGroupIdsBySlug: new Map<string, string[]>(),
      orgIdentityIds: new Set()
    });

    expect(problems).toEqual(["Environments can only be set on Secrets Management project templates."]);
  });

  test("refuses unescaped template expressions in role permissions", () => {
    const { problems } = resolve(
      template({
        roles: {
          strict: false,
          items: [
            {
              name: "Deployer",
              slug: "deployer",
              permissions: [
                {
                  subject: "secrets",
                  action: ["read"],
                  conditions: { secretPath: { $eq: "{{{identity.metadata.path}}}" } }
                } as never
              ]
            }
          ]
        }
      })
    );

    expect(problems).toEqual([
      'Role "deployer" has permission conditions with an unsupported template expression. Only escaped {{identity.*}} expressions are allowed.'
    ]);
  });
});

describe("normalizeProjectTemplateV2Request", () => {
  test("drops a user or group a read template names with null and treats a null identityId as unset", () => {
    const normalized = normalizeProjectTemplateV2Request({
      environments: { strict: false, items: [] },
      accessControl: {
        roles: { strict: false, items: [] },
        users: {
          strict: false,
          items: [
            { id: USER_ITEM_ID, username: null, roles: ["viewer"] },
            { username: "ada@example.com", roles: ["viewer"] }
          ]
        },
        groups: { strict: false, items: [{ slug: null, roles: ["viewer"] }] },
        identities: { strict: false, items: [{ identityId: null, identityName: "deploy-bot", roles: ["member"] }] }
      }
    });

    expect(normalized.accessControl.users.items).toEqual([{ username: "ada@example.com", roles: ["viewer"] }]);
    expect(normalized.accessControl.groups.items).toEqual([]);
    expect(normalized.accessControl.identities.items).toEqual([
      { identityId: undefined, identityName: "deploy-bot", roles: ["member"] }
    ]);
  });
});
