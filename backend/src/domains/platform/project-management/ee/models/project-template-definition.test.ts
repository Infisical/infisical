import { randomUUID } from "node:crypto";

import { describe, expect, test } from "vitest";

import { RuleViolationError } from "@app/domains/lib/errors";

import { ProjectTemplateDefinition, TProjectTemplateDefinitionDraft } from "./project-template-definition";

const readSecrets = [{ subject: "secrets", action: ["read"] }];

const draft = (overrides: Partial<TProjectTemplateDefinitionDraft> = {}): TProjectTemplateDefinitionDraft => ({
  environments: { allowProjectItems: true, items: [{ name: "Development", slug: "dev", position: 1 }] },
  roles: { allowProjectItems: true, items: [{ name: "Reader", slug: "reader", permissions: readSecrets }] },
  users: { allowProjectItems: true, items: [] },
  groups: { allowProjectItems: true, items: [] },
  identities: { allowProjectItems: true, items: [] },
  ...overrides
});

const problemsOf = (work: () => unknown): string[] => {
  try {
    work();
  } catch (error) {
    if (error instanceof RuleViolationError) return (error.details as { problems: string[] }).problems;
    throw error;
  }
  throw new Error("expected a refusal");
};

describe("ProjectTemplateDefinition.fromDraft", () => {
  test("should give new items an id, keep existing ids, and pack role permissions", async () => {
    // Setup
    const first = ProjectTemplateDefinition.fromDraft(draft());
    const [dev] = first.toJSON().environments.items;

    // Action
    const second = ProjectTemplateDefinition.fromDraft(
      draft({
        environments: {
          allowProjectItems: false,
          items: [
            { id: dev.id, name: "Dev", slug: "dev", position: 1 },
            { name: "Production", slug: "prod", position: 2 }
          ]
        }
      }),
      first
    );

    // Assert
    const { environments } = second.toJSON();
    expect(environments.allowProjectItems).toBe(false);
    expect(environments.items[0]).toEqual({ id: dev.id, name: "Dev", slug: "dev", position: 1 });
    expect(environments.items[1].id).not.toBe(dev.id);
    expect(second.toUnpacked().roles.items[0].permissions).toEqual([
      { subject: "secrets", action: ["read"], inverted: false }
    ]);
  });

  test("should refuse an item id the template doesn't hold", async () => {
    // Setup
    const unknownId = randomUUID();

    // Action
    const problems = problemsOf(() =>
      ProjectTemplateDefinition.fromDraft(
        draft({
          environments: { allowProjectItems: true, items: [{ id: unknownId, name: "Dev", slug: "dev", position: 1 }] }
        })
      )
    );

    // Assert
    expect(problems).toEqual([
      `The environments item IDs "${unknownId}" do not belong to this template. Leave the ID out to add a new item.`
    ]);
  });

  test("should report every problem at once", async () => {
    // Setup
    const userId = randomUUID();

    // Action
    const problems = problemsOf(() =>
      ProjectTemplateDefinition.fromDraft(
        draft({
          environments: {
            allowProjectItems: true,
            items: [
              { name: "Dev", slug: "dev", position: 1 },
              { name: "Dev 2", slug: "dev", position: 3 }
            ]
          },
          roles: { allowProjectItems: true, items: [{ name: "Admin", slug: "admin", permissions: [] }] },
          users: { allowProjectItems: true, items: [{ userId, roles: ["deployer"] }] }
        })
      )
    );

    // Assert
    expect(problems).toEqual([
      'Environment slugs must be unique: "dev".',
      "Environment positions must be sequential, starting from 1.",
      'Role slug "admin" is reserved.',
      'Role name "Admin" is reserved.',
      expect.stringContaining('holds roles that are neither built in nor in the template: "deployer".')
    ]);
  });

  test("should accept members holding built-in roles and template roles", async () => {
    // Setup
    const input = draft({
      users: { allowProjectItems: true, items: [{ userId: randomUUID(), roles: ["admin", "reader"] }] },
      identities: {
        allowProjectItems: true,
        items: [{ identityId: null, identityName: "deploy-bot", roles: ["viewer"] }]
      }
    });

    // Action
    const definition = ProjectTemplateDefinition.fromDraft(input);

    // Assert
    expect(definition.toJSON().users.items[0].roles).toEqual(["admin", "reader"]);
    expect(definition.toJSON().identities.items[0].identityName).toBe("deploy-bot");
  });

  test("should refuse an identity item with both or neither of identityId and identityName", async () => {
    // Setup
    const input = draft({
      identities: {
        allowProjectItems: true,
        items: [
          { identityId: randomUUID(), identityName: "bot", roles: ["viewer"] },
          { identityId: null, identityName: null, roles: ["viewer"] }
        ]
      }
    });

    // Action
    const problems = problemsOf(() => ProjectTemplateDefinition.fromDraft(input));

    // Assert
    expect(problems).toHaveLength(2);
    problems.forEach((problem) => expect(problem).toContain("needs exactly one of identityId or identityName"));
  });

  test("should refuse pointing an existing member item at another user", async () => {
    // Setup
    const before = ProjectTemplateDefinition.fromDraft(
      draft({ users: { allowProjectItems: true, items: [{ userId: randomUUID(), roles: ["viewer"] }] } })
    );
    const [user] = before.toJSON().users.items;

    // Action
    const problems = problemsOf(() =>
      ProjectTemplateDefinition.fromDraft(
        draft({
          users: { allowProjectItems: true, items: [{ id: user.id, userId: randomUUID(), roles: ["viewer"] }] }
        }),
        before
      )
    );

    // Assert
    expect(problems).toEqual([
      `User item "${user.id}" can't change which user it adds. Remove it and add a new item instead.`
    ]);
  });

  test("should refuse a role slug change while a member holds the role, and allow it otherwise", async () => {
    // Setup
    const before = ProjectTemplateDefinition.fromDraft(draft());
    const [role] = before.toJSON().roles.items;
    const renamed = { id: role.id, name: "Reader", slug: "readers", permissions: readSecrets };

    // Action
    const problems = problemsOf(() =>
      ProjectTemplateDefinition.fromDraft(
        draft({
          roles: { allowProjectItems: true, items: [renamed] },
          users: { allowProjectItems: true, items: [{ userId: randomUUID(), roles: ["readers"] }] }
        }),
        before
      )
    );
    const withoutMembers = ProjectTemplateDefinition.fromDraft(
      draft({ roles: { allowProjectItems: true, items: [renamed] } }),
      before
    );

    // Assert
    expect(problems).toEqual([
      `Role "reader" can't change its slug to "readers" while members hold it. Remove it from those members first.`
    ]);
    expect(withoutMembers.toJSON().roles.items[0].slug).toBe("readers");
  });

  test("should allow removing a role together with the members holding it", async () => {
    // Setup
    const before = ProjectTemplateDefinition.fromDraft(
      draft({ users: { allowProjectItems: true, items: [{ userId: randomUUID(), roles: ["reader"] }] } })
    );

    // Action
    const after = ProjectTemplateDefinition.fromDraft(
      draft({ roles: { allowProjectItems: true, items: [] }, users: { allowProjectItems: true, items: [] } }),
      before
    );

    // Assert
    expect(after.toJSON().roles.items).toEqual([]);
  });
});

describe("ProjectTemplateDefinition.equals", () => {
  test("should ignore key order, as jsonb returns it", async () => {
    // Setup
    const definition = ProjectTemplateDefinition.fromDraft(draft());
    const { environments, roles, users, groups, identities } = definition.toJSON();
    const [env] = environments.items;
    const shuffled = ProjectTemplateDefinition.restore({
      identities,
      groups,
      users,
      roles,
      environments: {
        items: [{ position: env.position, slug: env.slug, name: env.name, id: env.id }],
        allowProjectItems: environments.allowProjectItems
      }
    });

    // Action
    const isEqual = definition.equals(shuffled);

    // Assert
    expect(isEqual).toBe(true);
  });
});
