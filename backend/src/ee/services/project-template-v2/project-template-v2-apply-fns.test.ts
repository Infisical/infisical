import { packRules } from "@casl/ability/extra";

import {
  planProjectTemplateV2Apply,
  TProjectTemplateV2ApplyLimits,
  toProjectTemplateV2ApplyTemplate,
  TProjectTemplateV2ApplyState,
  TProjectTemplateV2ApplyTemplate
} from "./project-template-v2-apply-fns";
import { ProjectTemplateV2ResourceType, TProjectTemplateV2Definition } from "./project-template-v2-types";

const ENV_ITEM = "00000000-0000-4000-8000-000000000001";
const ROLE_ITEM = "00000000-0000-4000-8000-000000000002";
const USER_ITEM = "00000000-0000-4000-8000-000000000003";
const IDENTITY_ITEM = "00000000-0000-4000-8000-000000000004";
const GROUP_ITEM = "00000000-0000-4000-8000-000000000005";

const PERMISSIONS = [{ subject: "secrets", action: ["read"] }];

const template = (overrides: Partial<TProjectTemplateV2ApplyTemplate> = {}): TProjectTemplateV2ApplyTemplate => ({
  environments: [{ id: ENV_ITEM, name: "Development", slug: "dev", position: 1 }],
  roles: [{ id: ROLE_ITEM, name: "Deployer", slug: "deployer", permissions: PERMISSIONS as never }],
  members: [
    {
      id: USER_ITEM,
      section: "users",
      actorId: "user-1",
      name: "user@example.com",
      roles: ["deployer"],
      reachable: true
    }
  ],
  createdIdentities: [{ id: IDENTITY_ITEM, name: "runner", roles: ["viewer"] }],
  ...overrides
});

const emptyProject = (): TProjectTemplateV2ApplyState => ({
  links: [],
  environments: [],
  roles: [],
  memberships: [],
  identities: []
});

// A project that already matches the template, every resource linked.
const appliedProject = (): TProjectTemplateV2ApplyState => ({
  links: [
    {
      id: "link-env",
      resourceType: ProjectTemplateV2ResourceType.Environment,
      resourceId: "env-1",
      templateItemId: ENV_ITEM
    },
    {
      id: "link-role",
      resourceType: ProjectTemplateV2ResourceType.Role,
      resourceId: "role-1",
      templateItemId: ROLE_ITEM
    },
    {
      id: "link-user",
      resourceType: ProjectTemplateV2ResourceType.Membership,
      resourceId: "membership-1",
      templateItemId: USER_ITEM
    },
    {
      id: "link-identity",
      resourceType: ProjectTemplateV2ResourceType.Identity,
      resourceId: "identity-1",
      templateItemId: IDENTITY_ITEM
    }
  ],
  environments: [{ id: "env-1", name: "Development", slug: "dev", position: 1, isPendingDeletion: false }],
  roles: [{ id: "role-1", name: "Deployer", slug: "deployer", permissions: packRules(PERMISSIONS as never) }],
  memberships: [
    {
      id: "membership-1",
      section: "users",
      actorId: "user-1",
      name: "user@example.com",
      roles: [{ slug: "deployer", isTemporary: false }]
    }
  ],
  identities: [
    { id: "identity-1", name: "runner", membershipId: "membership-2", roles: [{ slug: "viewer", isTemporary: false }] }
  ]
});

const NO_LIMITS: TProjectTemplateV2ApplyLimits = { environments: null, customRoles: null, groups: null };

const plan = (
  project: TProjectTemplateV2ApplyState,
  overrides: Partial<TProjectTemplateV2ApplyTemplate> = {},
  limits: Partial<TProjectTemplateV2ApplyLimits> = {}
) => planProjectTemplateV2Apply({ template: template(overrides), project, limits: { ...NO_LIMITS, ...limits } });

const summary = (result: ReturnType<typeof plan>) => {
  if (!result.ok) throw new Error(result.reason);
  return result.operations.map(({ action, section, name, resourceId }) => ({ action, section, name, resourceId }));
};

describe("planProjectTemplateV2Apply", () => {
  test("creates every item in a project that has none of them", () => {
    expect(summary(plan(emptyProject()))).toEqual([
      { action: "create", section: "environments", name: "Development", resourceId: null },
      { action: "create", section: "roles", name: "Deployer", resourceId: null },
      { action: "create", section: "users", name: "user@example.com", resourceId: null },
      { action: "create", section: "identities", name: "runner", resourceId: null }
    ]);
  });

  test("changes nothing in a project that already matches", () => {
    expect(summary(plan(appliedProject()))).toEqual([]);
  });

  test("updates linked items that differ from the template, renames included", () => {
    const result = plan(appliedProject(), {
      environments: [{ id: ENV_ITEM, name: "Dev", slug: "development", position: 1 }],
      roles: [{ id: ROLE_ITEM, name: "Deployer", slug: "deployer", permissions: [] }],
      members: [
        {
          id: USER_ITEM,
          section: "users",
          actorId: "user-1",
          name: "user@example.com",
          roles: ["admin"],
          reachable: true
        }
      ],
      createdIdentities: [{ id: IDENTITY_ITEM, name: "ci-runner", roles: ["viewer"] }]
    });
    expect(summary(result)).toEqual([
      { action: "update", section: "environments", name: "Dev", resourceId: "env-1" },
      { action: "update", section: "roles", name: "Deployer", resourceId: "role-1" },
      { action: "update", section: "users", name: "user@example.com", resourceId: "membership-1" },
      { action: "update", section: "identities", name: "ci-runner", resourceId: "identity-1" }
    ]);
  });

  describe("environment order", () => {
    const PROD_ITEM = "00000000-0000-4000-8000-000000000005";
    const environmentPositions = (result: ReturnType<typeof plan>) => {
      if (!result.ok) throw new Error(result.reason);
      return result.operations
        .filter((op) => op.section === "environments")
        .map(({ action, name, position }) => ({ action, name, position }));
    };
    // dev and prod linked, with the project's own qa between them.
    const projectWithOwnEnvironment = () => {
      const project = appliedProject();
      project.links.push({
        id: "link-prod",
        resourceType: ProjectTemplateV2ResourceType.Environment,
        resourceId: "env-prod",
        templateItemId: PROD_ITEM
      });
      project.environments.push(
        { id: "env-qa", name: "QA", slug: "qa", position: 2, isPendingDeletion: false },
        { id: "env-prod", name: "Production", slug: "prod", position: 3, isPendingDeletion: false }
      );
      return project;
    };

    test("changes nothing while the order matches", () => {
      const result = plan(projectWithOwnEnvironment(), {
        environments: [
          { id: ENV_ITEM, name: "Development", slug: "dev", position: 1 },
          { id: PROD_ITEM, name: "Production", slug: "prod", position: 2 }
        ]
      });
      expect(environmentPositions(result)).toEqual([]);
    });

    test("reorders template environments among their positions, leaving the project's own in place", () => {
      const result = plan(projectWithOwnEnvironment(), {
        environments: [
          { id: PROD_ITEM, name: "Production", slug: "prod", position: 1 },
          { id: ENV_ITEM, name: "Development", slug: "dev", position: 2 }
        ]
      });
      expect(environmentPositions(result)).toEqual([
        { action: "update", name: "Production", position: 1 },
        { action: "update", name: "Development", position: 3 }
      ]);
    });

    test("places a new environment by the template's order", () => {
      const project = appliedProject();
      project.environments.push({ id: "env-qa", name: "QA", slug: "qa", position: 2, isPendingDeletion: false });
      const result = plan(project, {
        environments: [
          { id: PROD_ITEM, name: "Production", slug: "prod", position: 1 },
          { id: ENV_ITEM, name: "Development", slug: "dev", position: 2 }
        ]
      });
      expect(environmentPositions(result)).toEqual([
        { action: "create", name: "Production", position: 1 },
        { action: "update", name: "Development", position: 3 }
      ]);
    });
  });

  test("replaces a temporary role a linked member holds", () => {
    const project = appliedProject();
    project.memberships[0].roles = [{ slug: "deployer", isTemporary: true }];
    expect(summary(plan(project))).toEqual([
      { action: "update", section: "users", name: "user@example.com", resourceId: "membership-1" }
    ]);
  });

  test("takes over the project's own environment, role and membership with the same slug or member", () => {
    const project = emptyProject();
    project.environments = [{ id: "own-env", name: "Dev", slug: "dev", position: 1, isPendingDeletion: false }];
    project.roles = [{ id: "own-role", name: "Deploy", slug: "deployer", permissions: [] }];
    project.memberships = [
      { id: "own-membership", section: "users", actorId: "user-1", name: "user@example.com", roles: [] }
    ];
    expect(summary(plan(project, { createdIdentities: [] }))).toEqual([
      { action: "manage", section: "environments", name: "Development", resourceId: "own-env" },
      { action: "manage", section: "roles", name: "Deployer", resourceId: "own-role" },
      { action: "manage", section: "users", name: "user@example.com", resourceId: "own-membership" }
    ]);
  });

  test("unlinks what was removed from the template and names it as the project does", () => {
    expect(
      summary(plan(appliedProject(), { environments: [], roles: [], members: [], createdIdentities: [] }))
    ).toEqual([
      { action: "unlink", section: "environments", name: "Development", resourceId: "env-1" },
      { action: "unlink", section: "roles", name: "Deployer", resourceId: "role-1" },
      { action: "unlink", section: "users", name: "user@example.com", resourceId: "membership-1" },
      { action: "unlink", section: "identities", name: "runner", resourceId: "identity-1" }
    ]);
  });

  test("leaves a member who left the org alone, without unlinking them", () => {
    const members = [
      {
        id: USER_ITEM,
        section: "users" as const,
        actorId: "user-1",
        name: "user-1",
        roles: ["admin"],
        reachable: false
      }
    ];
    expect(summary(plan(appliedProject(), { members }))).toEqual([]);
    expect(summary(plan(emptyProject(), { environments: [], roles: [], members, createdIdentities: [] }))).toEqual([]);
  });

  test("drops a link whose resource is gone and plans its item afresh", () => {
    const project = appliedProject();
    project.memberships = [];
    const result = plan(project);
    expect(result.ok && result.staleLinkIds).toEqual(["link-user"]);
    expect(summary(result)).toEqual([
      { action: "create", section: "users", name: "user@example.com", resourceId: null }
    ]);
  });

  test("refuses a slug another environment of the project holds", () => {
    const project = appliedProject();
    project.environments.push({
      id: "own-env",
      name: "Staging",
      slug: "staging",
      position: 2,
      isPendingDeletion: false
    });
    const result = plan(project, {
      environments: [{ id: ENV_ITEM, name: "Development", slug: "staging", position: 1 }]
    });
    expect(result).toEqual({
      ok: false,
      reason: 'The project already has another environment with the slug "staging".'
    });
  });

  test("refuses to take over an environment pending deletion", () => {
    const project = emptyProject();
    project.environments = [
      { id: "deleted-env", name: "Development", slug: "dev", position: 1, isPendingDeletion: true }
    ];
    const result = plan(project);
    expect(result.ok).toBe(false);
    expect(!result.ok && result.reason).toContain("pending deletion");
  });

  test("refuses to go past the plan's environment limit", () => {
    const project = emptyProject();
    project.environments = [{ id: "own-env", name: "Staging", slug: "staging", position: 2, isPendingDeletion: false }];
    expect(plan(project, {}, { environments: 1 })).toEqual({
      ok: false,
      reason: "The project would have 2 environments, more than the 1 your plan allows."
    });
    expect(plan(project, {}, { environments: 2 }).ok).toBe(true);
  });

  test("refuses to go past the plan's custom role limit", () => {
    const project = emptyProject();
    project.roles = [{ id: "own-role", name: "Auditor", slug: "auditor", permissions: [] }];
    expect(plan(project, {}, { customRoles: 1 })).toEqual({
      ok: false,
      reason: "The project would have 2 custom roles, more than the 1 your plan allows."
    });
    expect(plan(project, {}, { customRoles: 2 }).ok).toBe(true);
  });

  test("refuses to go past the plan's group limit", () => {
    const project = emptyProject();
    project.memberships = [{ id: "own-group", section: "groups", actorId: "group-2", name: "Ops", roles: [] }];
    const members = [
      {
        id: GROUP_ITEM,
        section: "groups" as const,
        actorId: "group-1",
        name: "Platform",
        roles: ["viewer"],
        reachable: true
      }
    ];
    expect(plan(project, { members }, { groups: 1 })).toEqual({
      ok: false,
      reason: "The project would have 2 groups, more than the 1 your plan allows."
    });
    expect(plan(project, { members }, { groups: 2 }).ok).toBe(true);
  });

  test("lets a project already over a cap take an apply that adds nothing to it", () => {
    const project = appliedProject();
    project.roles.push({ id: "own-role", name: "Auditor", slug: "auditor", permissions: [] });
    expect(plan(project, {}, { customRoles: 1 }).ok).toBe(true);
  });
});

describe("toProjectTemplateV2ApplyTemplate", () => {
  test("splits identities the template adds from the ones it creates", () => {
    const definition: TProjectTemplateV2Definition = {
      environments: { strict: false, items: [] },
      roles: { strict: false, items: [] },
      users: { strict: false, items: [{ id: USER_ITEM, userId: "user-1", roles: ["admin"] }] },
      groups: { strict: false, items: [] },
      identities: {
        strict: false,
        items: [
          { id: "item-org", identityId: "identity-1", identityName: null, roles: ["viewer"] },
          { id: IDENTITY_ITEM, identityId: null, identityName: "runner", roles: ["viewer"] }
        ]
      }
    };
    const result = toProjectTemplateV2ApplyTemplate(definition, {
      reachable: ({ actorId }) => actorId !== "user-1",
      nameOf: () => null
    });
    expect(result.members).toEqual([
      { id: USER_ITEM, section: "users", actorId: "user-1", name: "user-1", roles: ["admin"], reachable: false },
      {
        id: "item-org",
        section: "identities",
        actorId: "identity-1",
        name: "identity-1",
        roles: ["viewer"],
        reachable: true
      }
    ]);
    expect(result.createdIdentities).toEqual([{ id: IDENTITY_ITEM, name: "runner", roles: ["viewer"] }]);
  });
});
