import { AxiosError } from "axios";

import { newDraftKey } from "@app/helpers/projectTemplateV2";
import { AppConnection } from "@app/hooks/api/appConnections/enums";
import {
  HoneyTokenConfigStatus,
  HoneyTokenType,
  type THoneyTokenConfig
} from "@app/hooks/api/honeyToken";
import { ProjectType } from "@app/hooks/api/projects/types";
import { InfisicalProjectTemplate, type TProjectTemplate } from "@app/hooks/api/projectTemplates";
import { ProjectTemplateV2LinkStatus } from "@app/hooks/api/projectTemplatesV2";
import type {
  TProjectTemplateLink,
  TProjectTemplateV2,
  TProjectTemplateV2Input,
  TProjectTemplateV2Summary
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

type TemplateV2Fixture = Omit<TProjectTemplateV2, "isDefault"> & { linkedProjectCount: number };

const section = <T>(items: T[], strict = false) => ({ strict, items });

const templatesV2 = createFixtureStore<TemplateV2Fixture[]>([
  {
    id: "template-v2-production-services",
    orgId: "demo-org",
    name: "production-services",
    description: "Customer-facing services that deploy to production.",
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
  }
]);

const conflictPending = new Set(["template-v2-mobile-apps"]);

const DEMO_LINKED_PROJECT_ID = "payments-api";
const DEMO_LINKED_TEMPLATE_ID = "template-v2-production-services";

// payments-api was created from production-services: two of its environments, the deploy reviewer role, a user, a
// group, an org identity and the ledger-exporter identity the template created are read-only there.
const demoProjectLink: Omit<TProjectTemplateLink, "templateName"> = {
  templateId: DEMO_LINKED_TEMPLATE_ID,
  appliedRevision: 4,
  appliedAt: at(2),
  status: ProjectTemplateV2LinkStatus.Applied,
  lastError: null,
  environmentIds: ["payments-api-dev", "payments-api-prod"],
  roleIds: ["p-deploy-reviewer"],
  membershipIds: ["pm-priya", "pg-platform", "pi-k8s", "pi-ledger"],
  identityIds: ["6c1e8f42-b7d3-4a95-8e20-5f3a9d1c7b64"],
  groupIds: ["g-platform"]
};

const summaryOf = ({
  environments: _environments,
  accessControl: _accessControl,
  ...summary
}: TemplateV2Fixture): TProjectTemplateV2Summary => ({ ...summary, version: 2, isDefault: false });

const BUILT_IN_ID = "template-builtin-secret-manager";

const legacySummaryOf = (legacy: TProjectTemplate): TProjectTemplateV2Summary => ({
  id: legacy.id,
  orgId: "demo-org",
  name: legacy.name,
  description: legacy.description ?? null,
  version: 1,
  isDefault: false,
  revision: 1,
  lastAppliedRevision: null,
  lastAppliedAt: null,
  createdAt: legacy.createdAt,
  updatedAt: legacy.updatedAt,
  linkedProjectCount: 0
});

const defaultSummary: TProjectTemplateV2Summary = {
  id: BUILT_IN_ID,
  orgId: "demo-org",
  name: InfisicalProjectTemplate.Default,
  description: "Infisical's default Secrets Management project template",
  version: 2,
  isDefault: true,
  revision: 1,
  lastAppliedRevision: null,
  lastAppliedAt: null,
  createdAt: at(400),
  updatedAt: at(400),
  linkedProjectCount: 0
};

const viewOf = ({
  linkedProjectCount: _count,
  ...view
}: TemplateV2Fixture): TProjectTemplateV2 => ({
  ...view,
  isDefault: false
});

const defaultViewOf = (templateId: string): TProjectTemplateV2 | undefined => {
  if (templateId !== BUILT_IN_ID) return undefined;
  const { version: _version, linkedProjectCount: _count, ...summary } = defaultSummary;
  return {
    ...summary,
    environments: section([
      { id: `${templateId}-dev`, name: "Development", slug: "dev", position: 1 },
      { id: `${templateId}-staging`, name: "Staging", slug: "staging", position: 2 },
      { id: `${templateId}-prod`, name: "Production", slug: "prod", position: 3 }
    ]),
    accessControl: {
      roles: section([]),
      users: section([]),
      groups: section([]),
      identities: section([])
    }
  };
};

const resolveTemplateInput = (
  input: Partial<TProjectTemplateV2Input>
): Pick<TProjectTemplateV2, "environments" | "accessControl"> => {
  const id = (existing?: string) => existing ?? newDraftKey();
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
  useProjectTemplatesV2: ({ search }) => {
    const needle = search?.toLowerCase();
    const matches = (item: { name: string }) => !needle || item.name.includes(needle);
    const v2 = templatesV2.use().filter(matches);
    const legacy = templates
      .use()
      .filter(
        (item) =>
          item.type === ProjectType.SecretManager &&
          item.name !== InfisicalProjectTemplate.Default &&
          matches(item)
      );
    const defaults = [defaultSummary].filter(matches);
    const rows = [
      ...defaults,
      ...v2.map(summaryOf).sort((a, b) => a.name.localeCompare(b.name)),
      ...legacy.map(legacySummaryOf).sort((a, b) => a.name.localeCompare(b.name))
    ];
    return ok({ projectTemplates: rows, totalCount: rows.length });
  },
  useProjectTemplateLink: (projectId) => {
    const linked = templatesV2.use().find((item) => item.id === DEMO_LINKED_TEMPLATE_ID);
    if (projectId !== DEMO_LINKED_PROJECT_ID || !linked) return ok(null);
    return ok({ ...demoProjectLink, templateName: linked.name });
  },
  useProjectTemplateLinks: (projectIds) => {
    const linked = templatesV2.use().find((item) => item.id === DEMO_LINKED_TEMPLATE_ID);
    return ok(
      Object.fromEntries(
        projectIds.map((projectId) => [
          projectId,
          projectId === DEMO_LINKED_PROJECT_ID && linked
            ? { ...demoProjectLink, templateName: linked.name }
            : null
        ])
      )
    );
  },
  useProjectTemplateV2: (templateId) => {
    const found = templatesV2.use().find((item) => item.id === templateId);
    return {
      ...ok(found ? viewOf(found) : defaultViewOf(templateId)),
      refetch: async () => {
        const fresh = templatesV2.get().find((item) => item.id === templateId);
        return { data: fresh ? viewOf(fresh) : defaultViewOf(templateId) };
      }
    };
  },
  useCreateProjectTemplateV2: fixtureMutation(({ name, description, ...input }) => {
    assertTemplateV2NameFree(name);
    const created: TemplateV2Fixture = {
      id: `template-v2-${newDraftKey()}`,
      orgId: "demo-org",
      name,
      description: description ?? null,
      revision: 1,
      lastAppliedRevision: null,
      lastAppliedAt: null,
      createdAt: at(0),
      updatedAt: at(0),
      linkedProjectCount: 0,
      ...resolveTemplateInput({
        ...input,
        environments: input.environments ?? {
          strict: false,
          items: [
            { name: "Development", slug: "dev", position: 1 },
            { name: "Staging", slug: "staging", position: 2 },
            { name: "Production", slug: "prod", position: 3 }
          ]
        }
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
    templatesV2.update((list) => list.filter((item) => item.id !== templateId));
    return viewOf(current);
  }),
  useProjectTemplateV2Projects: (templateId) => {
    const linked = templatesV2.use().find((item) => item.id === templateId);
    if (templateId !== DEMO_LINKED_TEMPLATE_ID || !linked) return ok([]);
    return ok([
      {
        projectId: DEMO_LINKED_PROJECT_ID,
        projectName: "Payments API",
        status: ProjectTemplateV2LinkStatus.Applied,
        appliedRevision: linked.lastAppliedRevision,
        appliedAt: linked.lastAppliedAt ?? at(30),
        lastError: null
      }
    ]);
  },
  useProjectTemplateV2ApplyPreview: (templateId, revision) => {
    const found = templatesV2.use().find((item) => item.id === templateId);
    const isBehind = Boolean(found) && found?.lastAppliedRevision !== found?.revision;
    return ok({
      templateId,
      revision,
      projects:
        templateId === DEMO_LINKED_TEMPLATE_ID
          ? [
              {
                projectId: DEMO_LINKED_PROJECT_ID,
                projectName: "Payments API",
                error: null,
                operations: isBehind
                  ? (found?.environments.items ?? []).map((item) => ({
                      action: "update" as const,
                      section: "environments" as const,
                      name: item.name
                    }))
                  : []
              }
            ]
          : []
    });
  },
  useApplyProjectTemplateV2: fixtureMutation(({ templateId, revision }) => {
    const current = templatesV2.get().find((item) => item.id === templateId);
    if (!current) throw refused(400, "Project template not found.");
    if (current.revision !== revision)
      throw refused(
        409,
        `Project template "${current.name}" was changed after you loaded it. Reload it and review the changes, then apply it again.`
      );
    templatesV2.update((list) =>
      list.map((item) =>
        item.id === templateId
          ? { ...item, lastAppliedRevision: revision, lastAppliedAt: at(0) }
          : item
      )
    );
    return {
      templateId,
      revision,
      projectCount: templateId === DEMO_LINKED_TEMPLATE_ID ? 1 : 0,
      startedAt: at(0)
    };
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
  useAllOrgGroups: () => ok(orgGroups),
  useSearchOrgIdentities: ({ search }) => {
    const needle = (search?.name as { $contains?: string } | undefined)?.$contains?.toLowerCase();
    return ok({
      identities: needle
        ? orgIdentities.filter(({ identity }) => identity.name.toLowerCase().includes(needle))
        : orgIdentities
    });
  }
};
