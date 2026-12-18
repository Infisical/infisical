import { AxiosError } from "axios";

import { AppConnection } from "@app/hooks/api/appConnections/enums";
import {
  HoneyTokenConfigStatus,
  HoneyTokenType,
  type THoneyTokenConfig
} from "@app/hooks/api/honeyToken";
import { ProjectType } from "@app/hooks/api/projects/types";
import type { TProjectTemplate } from "@app/hooks/api/projectTemplates";
import {
  ProjectTemplateV2LinkStatus,
  type TProjectTemplateV2,
  type TProjectTemplateV2ApplyPreviewProject,
  type TProjectTemplateV2Input,
  type TProjectTemplateV2LinkedProject,
  type TProjectTemplateV2Summary,
  type TProjectTemplateV2SyncSummary
} from "@app/hooks/api/projectTemplatesV2";
import type { TProjectPermission } from "@app/hooks/api/roles/types";

import { createFixtureStore, fixtureMutation } from "../fixture-store";
import type {
  ProductSettingsAdapter,
  TemplateOrgGroup,
  TemplateOrgIdentity,
  TemplateOrgUser
} from "./contract";

const day = 24 * 3600 * 1000;
const at = (daysAgo: number) => new Date(Date.now() - daysAgo * day).toISOString();
const ok = <T>(data: T) => ({ data, isPending: false, error: null });

const allow = (subject: string, ...action: string[]): TProjectPermission => ({ subject, action });

const SECRET_SUBJECTS = ["secrets", "secret-folders", "secret-imports", "dynamic-secrets"];

const builtInRoles: TProjectTemplate["roles"] = [
  {
    slug: "admin",
    name: "Admin",
    permissions: [
      ...SECRET_SUBJECTS.map((subject) => allow(subject, "read", "create", "edit", "delete")),
      allow("member", "read", "create", "edit", "delete"),
      allow("role", "read", "create", "edit", "delete"),
      allow("settings", "read", "edit", "delete"),
      allow("environments", "read", "create", "edit", "delete")
    ]
  },
  {
    slug: "member",
    name: "Developer",
    permissions: [
      ...SECRET_SUBJECTS.map((subject) => allow(subject, "read", "create", "edit", "delete")),
      allow("member", "read"),
      allow("environments", "read")
    ]
  },
  {
    slug: "viewer",
    name: "Viewer",
    permissions: [
      ...SECRET_SUBJECTS.map((subject) => allow(subject, "read")),
      allow("member", "read")
    ]
  },
  { slug: "no-access", name: "No Access", permissions: [] }
];

const kmsBuiltInRoles: TProjectTemplate["roles"] = [
  {
    slug: "admin",
    name: "Admin",
    permissions: [
      allow("cmek", "read", "create", "edit", "delete", "encrypt", "decrypt"),
      allow("member", "read", "create", "edit", "delete"),
      allow("role", "read", "create", "edit", "delete")
    ]
  },
  {
    slug: "member",
    name: "Developer",
    permissions: [allow("cmek", "read", "encrypt", "decrypt"), allow("member", "read")]
  },
  { slug: "viewer", name: "Viewer", permissions: [allow("cmek", "read"), allow("member", "read")] },
  { slug: "no-access", name: "No Access", permissions: [] }
];

const environments = (...names: [string, string][]) =>
  names.map(([name, slug], index) => ({ name, slug, position: index + 1 }));

const withBuiltInRoles = (type: ProjectType, custom: TProjectTemplate["roles"]) => {
  const builtIns = type === ProjectType.KMS ? kmsBuiltInRoles : builtInRoles;
  const builtInSlugs = new Set(builtIns.map((role) => role.slug));
  return [...builtIns, ...custom.filter((role) => !builtInSlugs.has(role.slug))];
};

const standardEnvironments = () =>
  environments(["Development", "dev"], ["Staging", "staging"], ["Production", "prod"]);

const template = (
  overrides: Partial<TProjectTemplate> & Pick<TProjectTemplate, "id" | "name">,
  daysAgo: number
): TProjectTemplate => {
  const type = overrides.type ?? ProjectType.SecretManager;
  return {
    environments: null,
    users: null,
    groups: null,
    identities: null,
    projectManagedIdentities: null,
    createdAt: at(daysAgo),
    updatedAt: at(Math.max(daysAgo - 3, 0)),
    ...overrides,
    type,
    roles: withBuiltInRoles(type, overrides.roles ?? [])
  };
};

const templates = createFixtureStore<TProjectTemplate[]>([
  template(
    {
      id: "template-default",
      name: "default",
      description: "Create projects with Infisical's default environments and roles.",
      roles: builtInRoles,
      environments: standardEnvironments()
    },
    400
  ),
  template(
    {
      id: "template-backend-services",
      name: "backend-services",
      description: "API and worker services with a shared deploy pipeline.",
      environments: standardEnvironments(),
      roles: [
        {
          slug: "deployer",
          name: "Deployer",
          permissions: [
            {
              subject: "secrets",
              action: ["describeSecret", "readValue"],
              conditions: { environment: { $in: ["staging", "prod"] } }
            },
            allow("secret-syncs", "read", "sync-secrets"),
            allow("environments", "read")
          ]
        },
        {
          slug: "on-call",
          name: "On-call engineer",
          permissions: [
            allow("secrets", "describeSecret", "readValue", "edit"),
            allow("secret-rollback", "read", "create")
          ]
        }
      ],
      users: [
        { username: "maya.patel@acme.dev", roles: ["admin"] },
        { username: "jonas.weber@acme.dev", roles: ["member", "deployer"] },
        { username: "lena.okafor@acme.dev", roles: ["on-call"] }
      ],
      groups: [
        { groupSlug: "platform-engineering", roles: ["member"] },
        { groupSlug: "sre", roles: ["on-call"] }
      ],
      identities: [
        {
          identityId: "identity-github-actions",
          identityName: "github-actions-ci",
          roles: ["deployer"]
        }
      ],
      projectManagedIdentities: [{ name: "service-runtime", roles: ["viewer"] }]
    },
    120
  ),
  template(
    {
      id: "template-data-platform",
      name: "data-platform",
      description: "Warehouses, pipelines and notebooks.",
      environments: environments(["Development", "dev"], ["QA", "qa"], ["Production", "prod"]),
      roles: [
        {
          slug: "analyst",
          name: "Analyst",
          permissions: [allow("secrets", "describeSecret"), allow("dynamic-secrets", "lease")]
        }
      ],
      users: [
        { username: "priya.raman@acme.dev", roles: ["admin"] },
        { username: "tomas.silva@acme.dev", roles: ["analyst"] }
      ],
      groups: [{ groupSlug: "data-science", roles: ["analyst"] }]
    },
    74
  ),
  template(
    {
      id: "template-frontend-apps",
      name: "frontend-apps",
      environments: environments(
        ["Development", "development"],
        ["Preview", "preview"],
        ["Production", "production"]
      ),
      users: [{ username: "sam.cho@acme.dev", roles: ["member"] }]
    },
    31
  ),
  template(
    {
      id: "template-kms-default",
      name: "default",
      type: ProjectType.KMS,
      description: "Create projects with Infisical's default roles.",
      roles: kmsBuiltInRoles
    },
    400
  ),
  template(
    {
      id: "template-kms-signing",
      name: "release-signing",
      type: ProjectType.KMS,
      description: "Keys for signing release artifacts.",
      roles: [
        {
          slug: "key-operator",
          name: "Key operator",
          permissions: [allow("cmek", "read", "encrypt", "decrypt")]
        }
      ],
      users: [{ username: "maya.patel@acme.dev", roles: ["admin"] }],
      identities: [
        { identityId: "identity-release-bot", identityName: "release-bot", roles: ["key-operator"] }
      ]
    },
    18
  )
]);

const orgUsers: TemplateOrgUser[] = [
  ["Maya", "Patel"],
  ["Jonas", "Weber"],
  ["Lena", "Okafor"],
  ["Priya", "Raman"],
  ["Tomas", "Silva"],
  ["Sam", "Cho"],
  ["Ines", "Moreau"],
  ["Kenji", "Watanabe"]
].map(([firstName, lastName]) => {
  const username = `${firstName}.${lastName}@acme.dev`.toLowerCase();
  return {
    id: `user-${firstName.toLowerCase()}`,
    user: { username, email: username, firstName, lastName }
  };
});

const orgGroups: TemplateOrgGroup[] = [
  ["Platform Engineering", "platform-engineering"],
  ["SRE", "sre"],
  ["Data Science", "data-science"],
  ["Security", "security"],
  ["Contractors", "contractors"]
].map(([name, slug]) => ({ id: `group-${slug}`, name, slug }));

const orgIdentities: TemplateOrgIdentity[] = [
  ["identity-github-actions", "github-actions-ci"],
  ["identity-release-bot", "release-bot"],
  ["identity-k8s-operator", "k8s-secrets-operator"],
  ["identity-terraform", "terraform-cloud"],
  ["identity-backstage", "backstage-catalog"]
].map(([id, name]) => ({ identity: { id, name } }));

// Shaped like the server's 400 and 409, so the editor shows the same message and conflict state as live.
const refused = (status: 400 | 409, message: string) =>
  new AxiosError(message, "ERR_BAD_REQUEST", undefined, undefined, {
    status,
    statusText: status === 409 ? "Conflict" : "Bad Request",
    headers: {},
    config: { headers: {} as never },
    data: { message }
  });

type TemplateV2Fixture = Omit<TProjectTemplateV2, "syncSummary"> & { linkedProjectCount: number };

const section = <T>(items: T[], strict = false) => ({ strict, items });

const templatesV2 = createFixtureStore<TemplateV2Fixture[]>([
  {
    id: "template-v2-production-services",
    orgId: "demo-org",
    name: "production-services",
    description: "Customer-facing services that deploy to production.",
    type: ProjectType.SecretManager,
    revision: 4,
    lastAppliedRevision: 4,
    lastAppliedAt: at(2),
    createdAt: at(90),
    updatedAt: at(2),
    linkedProjectCount: 6,
    environments: section([
      { id: "env-v2-dev", name: "Development", slug: "dev", position: 1 },
      { id: "env-v2-staging", name: "Staging", slug: "staging", position: 2 },
      { id: "env-v2-prod", name: "Production", slug: "prod", position: 3 }
    ]),
    accessControl: {
      roles: section([
        {
          id: "role-v2-on-call",
          name: "On-call",
          slug: "on-call",
          permissions: [
            allow("secrets", "describeSecret", "readValue", "edit"),
            allow("secret-rollback", "read", "create")
          ]
        },
        {
          id: "role-v2-deployer",
          name: "Deployer",
          slug: "deployer",
          permissions: [
            allow("secret-syncs", "read", "sync-secrets"),
            allow("environments", "read")
          ]
        }
      ]),
      users: section([
        {
          id: "user-v2-maya",
          userId: "user-maya",
          username: "maya.patel@acme.dev",
          roles: ["admin"]
        },
        {
          id: "user-v2-lena",
          userId: "user-lena",
          username: "lena.okafor@acme.dev",
          roles: ["on-call"]
        },
        { id: "user-v2-gone", userId: "user-departed", username: null, roles: ["member"] }
      ]),
      groups: section(
        [
          {
            id: "group-v2-platform",
            groupId: "group-platform-engineering",
            slug: "platform-engineering",
            name: "Platform Engineering",
            roles: ["member"]
          }
        ],
        true
      ),
      identities: section([
        {
          id: "identity-v2-gha",
          identityId: "identity-github-actions",
          identityName: "github-actions-ci",
          roles: ["deployer"]
        },
        { id: "identity-v2-runtime", identityId: null, identityName: "runtime", roles: ["viewer"] }
      ])
    }
  },
  {
    id: "template-v2-mobile-apps",
    orgId: "demo-org",
    name: "mobile-apps",
    description: "Someone else edits this one while you do: your first save conflicts.",
    type: ProjectType.SecretManager,
    revision: 2,
    lastAppliedRevision: null,
    lastAppliedAt: null,
    createdAt: at(20),
    updatedAt: at(5),
    linkedProjectCount: 0,
    environments: section(
      [
        { id: "env-v2-mobile-dev", name: "Development", slug: "dev", position: 1 },
        { id: "env-v2-mobile-prod", name: "Production", slug: "prod", position: 2 }
      ],
      true
    ),
    accessControl: {
      roles: section([]),
      users: section([
        { id: "user-v2-sam", userId: "user-sam", username: "sam.cho@acme.dev", roles: ["member"] }
      ]),
      groups: section([]),
      identities: section([])
    }
  },
  {
    id: "template-v2-kms-signing",
    orgId: "demo-org",
    name: "signing-keys",
    description: "Keys for signing release artifacts.",
    type: ProjectType.KMS,
    revision: 1,
    lastAppliedRevision: null,
    lastAppliedAt: null,
    createdAt: at(8),
    updatedAt: at(8),
    linkedProjectCount: 0,
    environments: section([]),
    accessControl: {
      roles: section([]),
      users: section([
        {
          id: "user-v2-kms-maya",
          userId: "user-maya",
          username: "maya.patel@acme.dev",
          roles: ["cryptographic-operator"]
        }
      ]),
      groups: section([]),
      identities: section([])
    }
  }
]);

const conflictPending = new Set(["template-v2-mobile-apps"]);

type LinkedProjectFixture = TProjectTemplateV2LinkedProject & { templateId: string };

const linked = (
  projectName: string,
  status: ProjectTemplateV2LinkStatus,
  appliedRevision: number | null,
  daysAgo: number,
  lastError: string | null = null
): LinkedProjectFixture => ({
  templateId: "template-v2-production-services",
  projectId: `project-${projectName}`,
  projectName,
  projectSlug: projectName,
  status,
  appliedRevision,
  lastAttemptedRevision: appliedRevision,
  lastError,
  updatedAt: at(daysAgo)
});

const NO_ADMIN_LEFT =
  "Applying would leave this project without an admin. Give someone admin in the template.";
const DEPARTED_USER_WARNING =
  "A user in the template is no longer in the organization, so they weren't added.";

// search-service fails every apply, so the failures panel and Retry have something to show.
const linkedProjects = createFixtureStore<LinkedProjectFixture[]>([
  linked("checkout-api", ProjectTemplateV2LinkStatus.Applied, 4, 2),
  linked("web-storefront", ProjectTemplateV2LinkStatus.Applied, 4, 2),
  linked("notifications", ProjectTemplateV2LinkStatus.Applied, 4, 2),
  linked("payments-worker", ProjectTemplateV2LinkStatus.Applied, 3, 9),
  linked("inventory-api", ProjectTemplateV2LinkStatus.Applied, 2, 30),
  linked("search-service", ProjectTemplateV2LinkStatus.Failed, 3, 2, NO_ADMIN_LEFT)
]);

const linksOf = (templateId: string, links = linkedProjects.get()) =>
  links.filter((link) => link.templateId === templateId);

const syncSummaryOf = (
  target: Pick<TemplateV2Fixture, "id" | "revision">,
  links: LinkedProjectFixture[]
): TProjectTemplateV2SyncSummary => {
  const summary = { upToDate: 0, behind: 0, applying: 0, failed: 0 };
  linksOf(target.id, links).forEach((link) => {
    if (link.status === ProjectTemplateV2LinkStatus.Pending) summary.applying += 1;
    else if (link.status === ProjectTemplateV2LinkStatus.Applied)
      summary[(link.appliedRevision ?? 0) < target.revision ? "behind" : "upToDate"] += 1;
    else summary.failed += 1;
  });
  return summary;
};

const summaryOf = (
  { environments: _environments, accessControl: _accessControl, ...summary }: TemplateV2Fixture,
  links: LinkedProjectFixture[]
): TProjectTemplateV2Summary => ({
  ...summary,
  linkedProjectCount: linksOf(summary.id, links).length,
  syncSummary: syncSummaryOf(summary, links)
});

const viewOf = (
  { linkedProjectCount: _count, ...view }: TemplateV2Fixture,
  links = linkedProjects.get()
): TProjectTemplateV2 => ({ ...view, syncSummary: syncSummaryOf(view, links) });

const previewOf = (
  target: TemplateV2Fixture,
  link: LinkedProjectFixture
): TProjectTemplateV2ApplyPreviewProject => {
  const behind = (link.appliedRevision ?? 0) < target.revision;
  const failing = link.projectName === "search-service";
  const changes = {
    environments: { created: 0, updated: 0, adopted: 0, reordered: false },
    roles: { created: 0, updated: behind ? 1 : 0, adopted: 0 },
    members: { added: behind ? 2 : 0, updated: behind ? 1 : 0, adopted: 0 },
    unlinked: 0
  };
  if (link.projectName === "inventory-api") {
    changes.environments = { created: 1, updated: 0, adopted: 1, reordered: true };
    changes.unlinked = 1;
  }
  return {
    projectId: link.projectId,
    projectName: link.projectName,
    projectSlug: link.projectSlug,
    status: link.status,
    appliedRevision: link.appliedRevision,
    hasChanges: behind || failing,
    changes,
    problems: failing ? [NO_ADMIN_LEFT] : [],
    warnings: behind ? [DEPARTED_USER_WARNING] : []
  };
};

const DEMO_APPLY_MS = 2500;

// Queues the projects, then lands each result a moment later, as the background run does.
const runDemoApply = (templateId: string, revision: number, projectId?: string) => {
  const targets = (link: LinkedProjectFixture) =>
    link.templateId === templateId && (!projectId || link.projectId === projectId);
  linkedProjects.update((links) =>
    links.map((link) =>
      targets(link)
        ? {
            ...link,
            status: ProjectTemplateV2LinkStatus.Pending,
            lastAttemptedRevision: revision,
            lastError: null,
            updatedAt: new Date().toISOString()
          }
        : link
    )
  );
  setTimeout(() => {
    linkedProjects.update((links) =>
      links.map((link) => {
        if (!targets(link) || link.status !== ProjectTemplateV2LinkStatus.Pending) return link;
        const failing = link.projectName === "search-service";
        return {
          ...link,
          status: failing
            ? ProjectTemplateV2LinkStatus.Failed
            : ProjectTemplateV2LinkStatus.Applied,
          appliedRevision: failing ? link.appliedRevision : revision,
          lastError: failing ? NO_ADMIN_LEFT : null,
          updatedAt: new Date().toISOString()
        };
      })
    );
  }, DEMO_APPLY_MS);
};

const resolveTemplateInput = (
  input: Partial<TProjectTemplateV2Input>
): Pick<TProjectTemplateV2, "environments" | "accessControl"> => {
  const id = (existing?: string) => existing ?? crypto.randomUUID();
  const access = input.accessControl;
  return {
    environments: section(
      (input.environments?.items ?? []).map((env) => ({ ...env, id: id(env.id) })),
      input.environments?.strict
    ),
    accessControl: {
      roles: section(
        (access?.roles.items ?? []).map((role) => ({ ...role, id: id(role.id) })),
        access?.roles.strict
      ),
      users: section(
        (access?.users.items ?? []).map((user) => {
          const known = orgUsers.find((item) => item.user.username === user.username.toLowerCase());
          if (!known) throw refused(400, `User "${user.username}" is not in this organization.`);
          return {
            id: id(user.id),
            userId: known.id,
            username: known.user.username,
            roles: user.roles
          };
        }),
        access?.users.strict
      ),
      groups: section(
        (access?.groups.items ?? []).map((group) => {
          const known = orgGroups.find((item) => item.slug === group.slug);
          if (!known) throw refused(400, `Group "${group.slug}" is not in this organization.`);
          return {
            id: id(group.id),
            groupId: known.id,
            slug: known.slug,
            name: known.name,
            roles: group.roles
          };
        }),
        access?.groups.strict
      ),
      identities: section(
        (access?.identities.items ?? []).map((identity) => {
          const known = orgIdentities.find((item) => item.identity.id === identity.identityId);
          return {
            id: id(identity.id),
            identityId: known?.identity.id ?? null,
            identityName: known?.identity.name ?? identity.identityName ?? null,
            roles: identity.roles
          };
        }),
        access?.identities.strict
      )
    }
  };
};

const assertTemplateV2NameFree = (name: string, exceptId?: string) => {
  if (templatesV2.get().some((item) => item.name === name && item.id !== exceptId))
    throw refused(400, `A project template named "${name}" already exists.`);
};

const awsConnections = [
  ["connection-aws-security", "aws-security-account"],
  ["connection-aws-prod", "aws-production"],
  ["connection-aws-sandbox", "aws-sandbox"]
].map(([id, name]) => ({ id, name, app: AppConnection.AWS, projectId: null }));

const honeyToken = createFixtureStore<THoneyTokenConfig | null>({
  id: "honey-token-aws",
  orgId: "demo-org",
  type: HoneyTokenType.AWS,
  connectionId: "connection-aws-security",
  status: HoneyTokenConfigStatus.Complete,
  createdAt: at(12),
  updatedAt: at(12),
  decryptedConfig: {
    webhookSigningKey: "0123456789abcdef".repeat(4),
    stackName: "infisical-honey-tokens",
    awsRegion: "us-east-1"
  }
});

export const productSettingsDemo: ProductSettingsAdapter = {
  useSubscription: () =>
    ok({ projectTemplates: true, crossProjectSecretSharing: true, environmentLimit: 0 }),
  useProjectTemplates: () => ok(templates.use()),
  useCreateProjectTemplate: fixtureMutation(({ name, description, type }) => {
    const isKms = type === ProjectType.KMS;
    const created = template(
      {
        id: `template-${crypto.randomUUID()}`,
        name,
        description,
        type: type ?? ProjectType.SecretManager,
        roles: isKms ? kmsBuiltInRoles : builtInRoles,
        environments: isKms ? null : standardEnvironments()
      },
      0
    );
    templates.update((current) => [...current, created]);
    return created;
  }),
  useUpdateProjectTemplate: fixtureMutation(({ templateId, ...changes }) => {
    const current = templates.get().find((item) => item.id === templateId);
    if (!current) throw new Error("Project template not found");
    const updated: TProjectTemplate = {
      ...current,
      ...(Object.fromEntries(
        Object.entries(changes).filter(([, value]) => value !== undefined)
      ) as Partial<TProjectTemplate>),
      roles: changes.roles ? withBuiltInRoles(current.type, changes.roles) : current.roles,
      updatedAt: at(0)
    };
    templates.update((list) => list.map((item) => (item.id === templateId ? updated : item)));
    return updated;
  }),
  useDeleteProjectTemplate: fixtureMutation(({ templateId }) => {
    templates.update((current) => current.filter((item) => item.id !== templateId));
    return {};
  }),
  useProjectTemplatesV2: ({ type, search }) => {
    const needle = search?.toLowerCase();
    const links = linkedProjects.use();
    const rows = templatesV2
      .use()
      .filter((item) => (!type || item.type === type) && (!needle || item.name.includes(needle)))
      .map((item) => summaryOf(item, links));
    return ok({ projectTemplates: rows, totalCount: rows.length });
  },
  useProjectTemplateV2: (templateId) => {
    const links = linkedProjects.use();
    const found = templatesV2.use().find((item) => item.id === templateId);
    return {
      ...ok(found ? viewOf(found, links) : undefined),
      refetch: async () => {
        const fresh = templatesV2.get().find((item) => item.id === templateId);
        return { data: fresh ? viewOf(fresh) : undefined };
      }
    };
  },
  useCreateProjectTemplateV2: fixtureMutation(({ name, description, type, ...input }) => {
    assertTemplateV2NameFree(name);
    const created: TemplateV2Fixture = {
      id: `template-v2-${crypto.randomUUID()}`,
      orgId: "demo-org",
      name,
      description: description ?? null,
      type,
      revision: 1,
      lastAppliedRevision: null,
      lastAppliedAt: null,
      createdAt: at(0),
      updatedAt: at(0),
      linkedProjectCount: 0,
      ...resolveTemplateInput({
        ...input,
        environments:
          input.environments ??
          (type === ProjectType.SecretManager
            ? {
                strict: false,
                items: [
                  { name: "Development", slug: "dev", position: 1 },
                  { name: "Staging", slug: "staging", position: 2 },
                  { name: "Production", slug: "prod", position: 3 }
                ]
              }
            : undefined)
      })
    };
    templatesV2.update((current) => [...current, created]);
    return viewOf(created);
  }),
  useUpdateProjectTemplateV2: fixtureMutation(
    ({ templateId, revision, name, description, ...input }) => {
      const current = templatesV2.get().find((item) => item.id === templateId);
      if (!current) throw refused(400, "Project template not found.");
      if (conflictPending.delete(templateId)) {
        templatesV2.update((list) =>
          list.map((item) =>
            item.id === templateId
              ? { ...item, revision: item.revision + 1, updatedAt: at(0) }
              : item
          )
        );
      }
      const latest = templatesV2.get().find((item) => item.id === templateId) ?? current;
      if (latest.revision !== revision)
        throw refused(
          409,
          `Project template "${latest.name}" was changed by someone else after you loaded it. Reload it to get the latest version, then make your changes again.`
        );
      assertTemplateV2NameFree(name, templateId);
      const updated: TemplateV2Fixture = {
        ...latest,
        name,
        description: description ?? null,
        revision: latest.revision + 1,
        updatedAt: at(0),
        ...resolveTemplateInput(input)
      };
      templatesV2.update((list) => list.map((item) => (item.id === templateId ? updated : item)));
      return viewOf(updated);
    }
  ),
  useDeleteProjectTemplateV2: fixtureMutation(({ templateId }) => {
    const current = templatesV2.get().find((item) => item.id === templateId);
    if (!current) throw refused(400, "Project template not found.");
    const view = viewOf(current);
    templatesV2.update((list) => list.filter((item) => item.id !== templateId));
    linkedProjects.update((links) => links.filter((link) => link.templateId !== templateId));
    return view;
  }),
  useProjectTemplateV2LinkedProjects: ({ templateId, search }) => {
    const needle = search?.toLowerCase();
    const projects = linksOf(templateId, linkedProjects.use())
      .filter((link) => !needle || link.projectName.includes(needle))
      .map(({ templateId: _templateId, ...project }) => project);
    return { ...ok({ projects, totalCount: projects.length }), refetch: async () => undefined };
  },
  useProjectTemplateV2ApplyPreview: ({ templateId, revision }, options) => {
    const links = linkedProjects.use();
    const found = templatesV2.use().find((item) => item.id === templateId);
    if (options?.enabled === false || !found) return ok(undefined);
    return ok({
      revision,
      projects: linksOf(templateId, links).map((link) => previewOf(found, link))
    });
  },
  useApplyProjectTemplateV2: fixtureMutation(({ templateId, revision, projectId }) => {
    const found = templatesV2.get().find((item) => item.id === templateId);
    if (!found) throw refused(400, "Project template not found.");
    if (found.revision !== revision)
      throw refused(
        409,
        `Project template "${found.name}" was changed after you reviewed it. Reload it, review the changes, then apply again.`
      );
    if (projectId && !linksOf(templateId).some((link) => link.projectId === projectId))
      throw refused(
        400,
        `Project "${projectId}" is not linked to project template "${found.name}".`
      );
    if (!projectId)
      templatesV2.update((list) =>
        list.map((item) =>
          item.id === templateId
            ? { ...item, lastAppliedRevision: revision, lastAppliedAt: at(0) }
            : item
        )
      );
    runDemoApply(templateId, revision, projectId);
    return { runId: crypto.randomUUID(), revision };
  }),
  useHoneyTokenConfig: () => ok(honeyToken.use()),
  useUpsertHoneyTokenConfig: fixtureMutation(({ connectionId, config }) => {
    honeyToken.update((current) => ({
      id: current?.id ?? "honey-token-aws",
      orgId: "demo-org",
      type: HoneyTokenType.AWS,
      connectionId,
      status: current?.status ?? HoneyTokenConfigStatus.VerificationPending,
      createdAt: current?.createdAt ?? at(0),
      updatedAt: at(0),
      decryptedConfig: {
        webhookSigningKey: config.webhookSigningKey,
        stackName: config.stackName ?? "infisical-honey-tokens",
        awsRegion: config.awsRegion ?? "us-east-1"
      }
    }));
    return {};
  }),
  useTestHoneyTokenConnection: fixtureMutation(() => {
    const stackName = honeyToken.get()?.decryptedConfig?.stackName ?? "infisical-honey-tokens";
    honeyToken.update((current) =>
      current ? { ...current, status: HoneyTokenConfigStatus.Complete } : current
    );
    return { isConnected: true, status: "CREATE_COMPLETE", stackName };
  }),
  useAppConnections: () => ok(awsConnections),
  useOrgUsers: () => ok(orgUsers),
  useOrgGroups: () => ok(orgGroups),
  useSearchOrgIdentities: ({ search }) => {
    const needle = (search?.name as { $contains?: string } | undefined)?.$contains?.toLowerCase();
    return ok({
      identities: needle
        ? orgIdentities.filter(({ identity }) => identity.name.toLowerCase().includes(needle))
        : orgIdentities
    });
  }
};
