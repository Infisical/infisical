import { useEffect, useState } from "react";

import { resolveSecretScanningProjectId } from "@app/helpers/secretScanningActiveProject";
import { SECRET_SCANNING_DATA_SOURCE_CONNECTION_MAP } from "@app/helpers/secretScanningV2";
import {
  AlertChannelType,
  AlertEventType,
  AlertPrincipalType,
  AlertResourceType
} from "@app/hooks/api/alerts/types";
import { AppConnection } from "@app/hooks/api/appConnections/enums";
import { OrderByDirection } from "@app/hooks/api/generic/types";
import {
  SecretScanningDataSource,
  SecretScanningFindingOrderBy,
  SecretScanningFindingSeverity,
  SecretScanningFindingStatus,
  SecretScanningResourceOrderBy,
  SecretScanningScanStatus,
  SecretScanningScanType
} from "@app/hooks/api/secretScanningV2/enums";
import type {
  TSecretScanningInstanceProject,
  TSecretScanningInstanceState
} from "@app/hooks/api/secretScanningV2/queries";
import type {
  TSecretScanningDataSource,
  TSecretScanningDataSourceOption,
  TSecretScanningDataSourceWithDetails,
  TSecretScanningFinding,
  TSecretScanningFindingLocation,
  TSecretScanningResource,
  TSecretScanningResourceWithDetails,
  TSecretScanningScanWithDetails
} from "@app/hooks/api/secretScanningV2/types";
import { GitLabDataSourceScope } from "@app/hooks/api/secretScanningV2/types/gitlab-data-source";

import { addDemoAlert } from "../cert-manager-settings/demo-alerts";
import { createFixtureStore, fixtureMutation } from "../fixture-store";
import { demoConnections, integrationsDemo } from "../integrations/demo";
import type { SecretScanningAdapter } from "./contract";

export const SECRET_SCANNING_DEMO_PROJECT_ID = "secret-scanning";

const projectId = SECRET_SCANNING_DEMO_PROJECT_ID;
const uuid = (prefix: string, index: number) =>
  `${prefix}000000-0000-4000-8000-${String(index).padStart(12, "0")}`;
const loadedAt = Date.now();
const ago = (minutes: number) => new Date(loadedAt - minutes * 60_000).toISOString();

const seeded: TSecretScanningDataSourceWithDetails[] = [
  {
    id: uuid("d5", 1),
    name: "acme-corp",
    description: "Production and platform repositories",
    type: SecretScanningDataSource.GitHub,
    config: {},
    lastScannedAt: ago(12),
    lastScanStatus: SecretScanningScanStatus.Completed,
    lastScanStatusMessage: null,
    isScanNewCommitsEnabled: true
  },
  {
    id: uuid("d5", 2),
    name: "acme-labs",
    description: null,
    type: SecretScanningDataSource.GitHub,
    config: {},
    lastScannedAt: ago(25),
    lastScanStatus: SecretScanningScanStatus.Scanning,
    lastScanStatusMessage: null,
    isScanNewCommitsEnabled: true
  },
  {
    id: uuid("d5", 3),
    name: "acme-oss",
    description: "Public open source projects",
    type: SecretScanningDataSource.GitHub,
    config: {},
    lastScannedAt: ago(60 * 6),
    lastScanStatus: SecretScanningScanStatus.Completed,
    lastScanStatusMessage: null,
    isScanNewCommitsEnabled: true
  },
  {
    id: uuid("d5", 4),
    name: "acme-platform",
    description: "Self-managed GitLab group",
    type: SecretScanningDataSource.GitLab,
    config: { scope: GitLabDataSourceScope.Group, groupId: 4821, groupName: "acme-platform" },
    lastScannedAt: ago(60 * 24 * 3),
    lastScanStatus: SecretScanningScanStatus.Completed,
    lastScanStatusMessage: null,
    isScanNewCommitsEnabled: false
  },
  {
    id: uuid("d5", 5),
    name: "acme-legacy",
    description: null,
    type: SecretScanningDataSource.Bitbucket,
    config: { workspaceSlug: "acme-legacy" },
    lastScannedAt: ago(60 * 24 * 9),
    lastScanStatus: SecretScanningScanStatus.Failed,
    lastScanStatusMessage: "Bitbucket returned 401 Unauthorized: the app password was revoked",
    isScanNewCommitsEnabled: true
  }
].map(
  (source) =>
    ({
      ...source,
      connectionId: null,
      connection: null,
      createdAt: ago(60 * 24 * 90),
      updatedAt: ago(60 * 24 * 90),
      projectId,
      isAutoScanEnabled: true,
      isHistoricalScanEnabled: true,
      isDiscoveryEnabled: true,
      isDisconnected: source.lastScanStatus === SecretScanningScanStatus.Failed,
      unresolvedFindings: null,
      resourceCount: 0
    }) as TSecretScanningDataSourceWithDetails
);

const repos: Record<string, string[]> = {
  "acme-corp": [
    "acme-corp/payments-api",
    "acme-corp/web-dashboard",
    "acme-corp/platform-core",
    "acme-corp/infra-terraform"
  ],
  "acme-labs": ["acme-labs/ml-pipelines", "acme-labs/checkout-prototype"],
  "acme-oss": ["acme-oss/acme-cli", "acme-oss/helm-charts"],
  "acme-platform": ["acme-platform/billing-service", "acme-platform/edge-proxy"],
  "acme-legacy": ["acme-legacy/monolith"]
};

const resources: TSecretScanningResource[] = seeded.flatMap((source, sourceIndex) =>
  (repos[source.name] ?? []).map((repo, repoIndex) => ({
    id: uuid("e5", sourceIndex * 10 + repoIndex + 1),
    dataSourceId: source.id,
    externalId: String(4_100_000 + sourceIndex * 10 + repoIndex),
    name: repo,
    createdAt: ago(60 * 24 * 90),
    updatedAt: ago(60 * 24 * 90)
  }))
);

const dataSourceStore = createFixtureStore(seeded);
const resourceStore = createFixtureStore(resources);

const unlisted: Record<string, string[]> = {
  "acme-corp": ["acme-corp/mobile-app", "acme-corp/docs-site"],
  "acme-labs": ["acme-labs/llm-evals"],
  "acme-oss": [],
  "acme-platform": ["acme-platform/observability"],
  "acme-legacy": ["acme-legacy/batch-jobs"]
};

type Seed = [
  repo: string,
  file: string,
  line: number,
  rule: string,
  author: string,
  commit: string,
  minutes: number
];

const open: Seed[] = [
  [
    "acme-corp/payments-api",
    "src/billing/stripe-client.ts",
    14,
    "stripe-access-token",
    "Maidul Islam",
    "3f9c2ab",
    12
  ],
  ["acme-corp/payments-api", ".env.example", 7, "generic-api-key", "Akhil", "b81e04d", 120],
  [
    "acme-corp/infra-terraform",
    "modules/rds/main.tf",
    42,
    "aws-access-token",
    "Carlos Monastyrski",
    "9a6d1f0",
    300
  ],
  [
    "acme-corp/web-dashboard",
    ".github/workflows/deploy.yml",
    27,
    "github-pat",
    "Adrian Kahali",
    "e2c7a95",
    480
  ],
  [
    "acme-corp/platform-core",
    "k8s/overlays/prod/secret.yaml",
    11,
    "private-key",
    "Scott Wilson",
    "41bb3c8",
    1440
  ],
  [
    "acme-labs/ml-pipelines",
    "notebooks/feature-store/load_events.ipynb",
    118,
    "gcp-api-key",
    "Lena Novak",
    "c03f9e2",
    1500
  ],
  [
    "acme-corp/web-dashboard",
    "src/lib/notifications/slack.ts",
    9,
    "slack-webhook-url",
    "Adrian Kahali",
    "7d2e6b1",
    2880
  ],
  [
    "acme-oss/acme-cli",
    "internal/auth/testdata/token.json",
    3,
    "jwt",
    "Saif Rahman",
    "f5a1c47",
    2950
  ],
  [
    "acme-corp/payments-api",
    "scripts/seed-customers.py",
    8,
    "sendgrid-api-token",
    "Akhil",
    "2b9f8d3",
    4320
  ],
  [
    "acme-labs/checkout-prototype",
    "server/config.js",
    22,
    "stripe-access-token",
    "Maidul Islam",
    "aa40e6c",
    5760
  ],
  [
    "acme-corp/platform-core",
    "deploy/helm/values-staging.yaml",
    64,
    "twilio-api-key",
    "Carlos Monastyrski",
    "5c71b0a",
    7200
  ],
  [
    "acme-oss/helm-charts",
    "charts/agent/values.yaml",
    31,
    "generic-api-key",
    "Scott Wilson",
    "d9e3a28",
    8640
  ],
  [
    "acme-corp/infra-terraform",
    "environments/prod/backend.tf",
    5,
    "aws-access-token",
    "Carlos Monastyrski",
    "08fd4b7",
    10080
  ],
  [
    "acme-corp/web-dashboard",
    "cypress/fixtures/session.json",
    2,
    "jwt",
    "Lena Novak",
    "6e2a9d1",
    20160
  ]
];

const rules = [
  "generic-api-key",
  "aws-access-token",
  "github-pat",
  "stripe-access-token",
  "private-key",
  "jwt"
];
const ruleDescriptions: Record<string, string> = {
  "generic-api-key":
    "Detected a Generic API Key, potentially exposing access to various services and sensitive operations.",
  "aws-access-token":
    "Identified a pattern that may indicate AWS credentials, risking unauthorized cloud resource access and data breaches on AWS platforms.",
  "github-pat":
    "Uncovered a GitHub Personal Access Token, potentially leading to unauthorized repository access and sensitive content exposure.",
  "stripe-access-token":
    "Found a Stripe Access Token, posing a risk to payment processing services and sensitive financial data.",
  "private-key":
    "Identified a Private Key, which may compromise cryptographic security and sensitive data encryption."
};
const authors = [
  "Saif Rahman",
  "Maidul Islam",
  "Akhil",
  "Adrian Kahali",
  "Scott Wilson",
  "Carlos Monastyrski",
  "Lena Novak"
];
const files = [
  "README.md",
  "config/default.json",
  "docker-compose.yml",
  "src/index.ts",
  "tests/fixtures/env.json",
  "Makefile"
];
const closedStatuses = [
  SecretScanningFindingStatus.Resolved,
  SecretScanningFindingStatus.FalsePositive,
  SecretScanningFindingStatus.Ignore
];

const closed = Array.from({ length: 37 }, (_, index) => {
  const repo = resources[(index * 5) % resources.length].name;
  return {
    seed: [
      repo,
      files[index % files.length],
      3 + ((index * 17) % 90),
      rules[(index * 7) % rules.length],
      authors[(index * 3) % authors.length],
      ((index + 11) * 2654435761).toString(16).slice(-7),
      60 * 24 * 7 * (2 + Math.floor(index / 3))
    ] as Seed,
    status: closedStatuses[(index >= 29 ? 1 : 0) + (index >= 35 ? 1 : 0)]
  };
});

const location = (
  [repo, file, line, rule, author, commit, minutes]: Seed,
  findingIndex: number,
  resourceId: string,
  index: number
): TSecretScanningFindingLocation => {
  const fingerprint = `${commit}:${file}:${rule}:${line}`;
  return {
    id: uuid("f2", findingIndex * 10 + index + 1),
    findingId: uuid("f1", findingIndex + 1),
    resourceId,
    resourceName: repo,
    scanId: uuid("a6", resources.findIndex((entry) => entry.id === resourceId) * 2 + 1),
    fingerprint,
    rule,
    details: {
      description: ruleDescriptions[rule] ?? "",
      startLine: line,
      endLine: line,
      startColumn: 1,
      endColumn: 40,
      file,
      link: `https://github.com/${repo}/blob/${commit}/${file}#L${line}`,
      symlinkFile: "",
      commit,
      entropy: "4.2",
      author,
      email: `${author.split(" ")[0].toLowerCase()}@acme.dev`,
      date: ago(minutes),
      message: "Update configuration",
      tags: [],
      ruleID: rule,
      fingerprint
    },
    createdAt: ago(minutes)
  };
};

const locationsByFinding = new Map<string, TSecretScanningFindingLocation[]>();

const finding = (seed: Seed, index: number, status: SecretScanningFindingStatus) => {
  const [repo, file, line, rule, , , minutes] = seed;
  const resource = resources.find((entry) => entry.name === repo) ?? resources[0];
  const dataSource = seeded.find((entry) => entry.id === resource.dataSourceId) ?? seeded[0];
  const id = uuid("f1", index + 1);
  const copies = (index % 2 === 0 ? 1 : 0) + (index % 3 === 0 ? 1 : 0);
  const locations = [
    location(seed, index, resource.id, 0),
    ...Array.from({ length: copies }, (_, copy) => {
      const olderCommit = ((index + copy + 3) * 2246822519).toString(16).slice(-7);
      return location(
        [
          repo,
          files[(files.indexOf(file) + copy + 1) % files.length],
          line + (copy + 1) * 4,
          rule,
          authors[(index + copy + 1) % authors.length],
          olderCommit,
          minutes + 60 * 24 * 3 * (copy + 1)
        ],
        index,
        resource.id,
        copy + 1
      );
    })
  ];
  locationsByFinding.set(id, locations);
  return {
    id,
    resources: [
      {
        id: resource.id,
        name: repo,
        dataSourceId: dataSource.id,
        dataSourceName: dataSource.name,
        dataSourceType: dataSource.type,
        locationCount: locations.length
      }
    ],
    rule,
    severity: SecretScanningFindingSeverity.High,
    status,
    locationCount: locations.length,
    projectId,
    lastDetectedAt: locations[0].createdAt,
    createdAt: locations[locations.length - 1].createdAt,
    updatedAt: ago(minutes)
  } satisfies TSecretScanningFinding;
};

const store = createFixtureStore<TSecretScanningFinding[]>([
  ...open.map((seed, index) => finding(seed, index, SecretScanningFindingStatus.Unresolved)),
  ...closed.map(({ seed, status }, index) => finding(seed, open.length + index, status))
]);

const sortKey: Record<SecretScanningFindingOrderBy, (entry: TSecretScanningFinding) => string> = {
  [SecretScanningFindingOrderBy.LastDetectedAt]: (entry) => entry.lastDetectedAt,
  [SecretScanningFindingOrderBy.CreatedAt]: (entry) => entry.createdAt,
  [SecretScanningFindingOrderBy.Rule]: (entry) => entry.rule,
  [SecretScanningFindingOrderBy.LocationCount]: (entry) =>
    String(entry.locationCount).padStart(6, "0"),
  [SecretScanningFindingOrderBy.Status]: (entry) => entry.status
};

const connections: Partial<Record<AppConnection, { id: string; name: string }[]>> = {
  [AppConnection.GitHubRadar]: [
    { id: uuid("c5", 1), name: "acme-github-app" },
    { id: uuid("c5", 2), name: "acme-labs-github-app" }
  ],
  [AppConnection.Bitbucket]: [{ id: uuid("c5", 3), name: "acme-bitbucket" }],
  [AppConnection.GitLab]: [{ id: uuid("c5", 4), name: "acme-gitlab" }]
};

const workspaces = ["acme", "acme-legacy", "acme-mobile"];

const groups = [
  { id: "4821", name: "acme-platform", fullName: "acme-platform", fullPath: "acme-platform" },
  { id: "4822", name: "payments", fullName: "acme / payments", fullPath: "acme/payments" },
  { id: "4823", name: "mobile", fullName: "acme / mobile", fullPath: "acme/mobile" }
];

const configStore = createFixtureStore({
  projectId,
  content: [
    "[extend]",
    "useDefault = true",
    "",
    "[[allowlists]]",
    'description = "Test fixtures"',
    'paths = ["""(.*?)(test|spec)/fixtures/"""]',
    "",
    "[[rules]]",
    'id = "acme-internal-token"',
    'description = "Acme internal service token"',
    "regex = '''acme_[a-z0-9]{32}'''",
    'keywords = ["acme_"]'
  ].join("\n") as string | null
});

let created = 0;
const scanSeed: TSecretScanningScanWithDetails[] = resources.flatMap((resource, index) => {
  const source = seeded.find((entry) => entry.id === resource.dataSourceId) ?? seeded[0];
  const failed = source.lastScanStatus === SecretScanningScanStatus.Failed;
  const lastAt = new Date(source.lastScannedAt ?? ago(60)).getTime();
  const at = (offsetMinutes: number) => new Date(lastAt - offsetMinutes * 60_000).toISOString();
  return [
    {
      id: uuid("a6", index * 2 + 1),
      resourceId: resource.id,
      resourceName: resource.name,
      type: SecretScanningScanType.Realtime,
      createdAt: at(index * 7),
      startedAt: at(index * 7),
      completedAt: failed ? null : at(index * 7 - 1),
      status: failed ? SecretScanningScanStatus.Failed : SecretScanningScanStatus.Completed,
      statusMessage: failed ? source.lastScanStatusMessage : null,
      unresolvedFindings: index % 3 === 0 ? 1 : 0,
      resolvedFindings: index % 4 === 0 ? 1 : 0
    },
    {
      id: uuid("a6", index * 2 + 2),
      resourceId: resource.id,
      resourceName: resource.name,
      type: SecretScanningScanType.Historical,
      createdAt: at(60 * 24 * 30 + index * 11),
      startedAt: at(60 * 24 * 30 + index * 11),
      completedAt: at(60 * 24 * 30 + index * 11 - 4),
      status: SecretScanningScanStatus.Completed,
      statusMessage: null,
      unresolvedFindings: 1 + (index % 2),
      resolvedFindings: index % 3
    }
  ];
});
const scanStore = createFixtureStore(scanSeed);

const resourceSortKey: Record<
  SecretScanningResourceOrderBy,
  (entry: TSecretScanningResourceWithDetails) => string | number
> = {
  [SecretScanningResourceOrderBy.Name]: (entry) => entry.name.toLowerCase(),
  [SecretScanningResourceOrderBy.Status]: (entry) => -entry.unresolvedFindings,
  [SecretScanningResourceOrderBy.LastScanned]: (entry) => entry.lastScannedAt ?? ""
};

const queueScans = (dataSourceId: string, resourceId?: string) => {
  const targets = resourceStore
    .get()
    .filter(
      (entry) => entry.dataSourceId === dataSourceId && (!resourceId || entry.id === resourceId)
    );
  const now = new Date().toISOString();
  scanStore.update((entries) => [
    ...targets.map((entry) => ({
      id: crypto.randomUUID(),
      resourceId: entry.id,
      resourceName: entry.name,
      type: SecretScanningScanType.Historical,
      createdAt: now,
      startedAt: null,
      completedAt: null,
      status: SecretScanningScanStatus.Queued,
      statusMessage: null,
      unresolvedFindings: 0,
      resolvedFindings: 0
    })),
    ...entries
  ]);
};

const addResources = (dataSourceId: string, names: string[]) => {
  const now = new Date().toISOString();
  const added = names.map((name) => ({
    id: crypto.randomUUID(),
    dataSourceId,
    externalId: String(Math.floor(Math.random() * 1_000_000)),
    name,
    createdAt: now,
    updatedAt: now
  }));
  resourceStore.update((entries) => [...entries, ...added]);
  return added.map(({ id, name }) => ({ id, name }));
};

const availableFor = (dataSourceId: string, included: TSecretScanningResource[]) => {
  const source = dataSourceStore.get().find((entry) => entry.id === dataSourceId);
  const names = new Set(included.map((entry) => entry.name));
  return [...(repos[source?.name ?? ""] ?? []), ...(unlisted[source?.name ?? ""] ?? [])].map(
    (name, index) => ({ externalId: String(5_100_000 + index), name, isIncluded: names.has(name) })
  );
};

const instanceProjects: TSecretScanningInstanceProject[] = [
  { id: projectId, name: "Secret Scanning", slug: "secret-scanning", createdAt: ago(60 * 24 * 90) },
  {
    id: "platform-scanning",
    name: "platform-scanning",
    slug: "platform-scanning",
    createdAt: ago(60 * 24 * 240)
  }
];

const instanceState: TSecretScanningInstanceState = {
  activeProjectId: projectId,
  projects: instanceProjects,
  isMultiInstance: instanceProjects.length > 1
};

const LOCATIONS_DELAY_MS = 600;
const fetchedLocations = new Set<string>();
const prefetchLocations = (findingId: string) => {
  window.setTimeout(() => fetchedLocations.add(findingId), LOCATIONS_DELAY_MS);
};

export const secretScanningDemo: SecretScanningAdapter = {
  useProjectId: (orgId) => ({
    data:
      resolveSecretScanningProjectId({
        orgId,
        activeProjectId: projectId,
        memberProjectIds: instanceProjects.map((project) => project.id)
      }) ?? projectId,
    isPending: false,
    error: null
  }),
  useInstanceState: () => ({ data: instanceState, isPending: false, error: null }),
  useFindings: ({
    status,
    dataSourceId,
    resourceId,
    scanId,
    orderBy,
    orderDirection,
    offset,
    limit
  }) => {
    const direction = orderDirection === OrderByDirection.ASC ? 1 : -1;
    const matched = store
      .use()
      .filter(
        (entry) =>
          (!status || entry.status === status) &&
          (!dataSourceId || entry.resources.some((item) => item.dataSourceId === dataSourceId)) &&
          (!resourceId || entry.resources.some((item) => item.id === resourceId)) &&
          (!scanId ||
            (locationsByFinding.get(entry.id) ?? []).some((item) => item.scanId === scanId))
      )
      .sort((a, b) => sortKey[orderBy](a).localeCompare(sortKey[orderBy](b)) * direction);
    return {
      data: { findings: matched.slice(offset, offset + limit), totalCount: matched.length },
      isPending: false,
      isPlaceholderData: false,
      error: null
    };
  },
  useFindingLocations: (findingId) => {
    const [, setFetched] = useState(0);
    const isPending = Boolean(findingId) && !fetchedLocations.has(findingId);
    useEffect(() => {
      if (!isPending) return undefined;
      const timer = window.setTimeout(() => {
        fetchedLocations.add(findingId);
        setFetched((count) => count + 1);
      }, LOCATIONS_DELAY_MS);
      return () => window.clearTimeout(timer);
    }, [findingId, isPending]);
    const locations = locationsByFinding.get(findingId) ?? [];
    return {
      data: isPending ? undefined : { locations, totalCount: locations.length },
      isPending,
      error: null,
      hasNextPage: false,
      isFetchingNextPage: false,
      fetchNextPage: async () => undefined,
      refetch: async () => undefined
    };
  },
  usePrefetchFindingLocations: () => prefetchLocations,
  useUnresolvedFindingCount: () => ({
    data: store.use().filter((entry) => entry.status === SecretScanningFindingStatus.Unresolved)
      .length,
    isPending: false,
    error: null
  }),
  useDataSources: () => ({ data: dataSourceStore.use(), isPending: false, error: null }),
  useDashboardDataSources: () => {
    const findings = store.use();
    const allResources = resourceStore.use();
    return {
      data: dataSourceStore.use().map((source) => ({
        ...source,
        resourceCount: allResources.filter((entry) => entry.dataSourceId === source.id).length,
        unresolvedFindings: source.lastScannedAt
          ? findings.filter(
              (entry) =>
                entry.resources.some((item) => item.dataSourceId === source.id) &&
                entry.status === SecretScanningFindingStatus.Unresolved
            ).length
          : null
      })),
      isPending: false,
      error: null
    };
  },
  useDataSourceOptions: () => ({
    data: [
      { name: "GitHub", type: SecretScanningDataSource.GitHub, connection: AppConnection.GitHub },
      {
        name: "Bitbucket",
        type: SecretScanningDataSource.Bitbucket,
        connection: AppConnection.Bitbucket
      },
      { name: "GitLab", type: SecretScanningDataSource.GitLab, connection: AppConnection.GitLab }
    ] as TSecretScanningDataSourceOption[],
    isPending: false,
    error: null
  }),
  useAvailableConnections: (app) => {
    const fromIntegrations = integrationsDemo
      .useConnections()
      .data?.filter((entry) => entry.app === app)
      .map(({ id, name }) => ({ id, name, projectId }));
    return {
      data: [
        ...(connections[app] ?? []).map((entry) => ({ ...entry, projectId })),
        ...(fromIntegrations ?? [])
      ],
      isPending: false,
      error: null
    };
  },
  useBitbucketWorkspaces: (connectionId, search) => ({
    data: connectionId
      ? workspaces
          .filter((slug) => !search || slug.includes(search.toLowerCase()))
          .map((slug) => ({ slug }))
      : [],
    isPending: false,
    error: null
  }),
  useGitLabGroups: (connectionId, search) => ({
    data: connectionId
      ? groups.filter((group) => !search || group.fullPath.includes(search.toLowerCase()))
      : [],
    isPending: false,
    error: null
  }),
  useCreateDataSource: fixtureMutation(({ connectionId, alerts, ...dto }) => {
    created += 1;
    const connection = [...Object.values(connections).flat(), ...demoConnections()].find(
      (entry) => entry?.id === connectionId
    );
    const now = new Date().toISOString();
    const entry = {
      ...dto,
      id: uuid("d6", created),
      description: dto.description ?? null,
      connectionId: connectionId ?? null,
      connection: connection
        ? {
            ...connection,
            app: SECRET_SCANNING_DATA_SOURCE_CONNECTION_MAP[dto.type]
          }
        : null,
      createdAt: now,
      updatedAt: now,
      isAutoScanEnabled: dto.isScanNewCommitsEnabled,
      isDisconnected: false,
      lastScannedAt: null,
      lastScanStatus: dto.isHistoricalScanEnabled ? SecretScanningScanStatus.Queued : null,
      lastScanStatusMessage: null,
      unresolvedFindings: null,
      resourceCount: 0
    } as TSecretScanningDataSourceWithDetails;
    unlisted[entry.name] = ["api", "web", "infra"].map((repo) => `${entry.name}/${repo}`);
    dataSourceStore.update((entries) => [...entries, entry]);
    const chosen =
      alerts ??
      [AlertEventType.SecretScanningSecretsDetected, AlertEventType.SecretScanningScanFailed].map(
        (eventType) => ({
          eventType,
          channels: [
            {
              name: "Email",
              channelType: AlertChannelType.Email,
              enabled: true,
              config: {},
              recipients: [
                { principalType: AlertPrincipalType.ProjectAdmins, principalId: dto.projectId }
              ]
            }
          ]
        })
      );
    chosen.forEach(({ eventType, channels }) =>
      addDemoAlert({
        name:
          eventType === AlertEventType.SecretScanningSecretsDetected
            ? "Secrets detected"
            : "Scan failure",
        eventType,
        resourceType: AlertResourceType.SecretScanning,
        resourceId: entry.id,
        projectId: dto.projectId,
        channels
      })
    );
    return entry;
  }),
  useConfig: () => ({ data: configStore.use(), isPending: false, error: null }),
  useUpdateConfig: fixtureMutation((config) => {
    configStore.update(() => config);
    return config;
  }),
  useUpdateDataSource: fixtureMutation(({ dataSourceId, type, projectId: _, ...changes }) => {
    dataSourceStore.update((entries) =>
      entries.map((entry) =>
        entry.id === dataSourceId
          ? ({ ...entry, ...changes, updatedAt: new Date().toISOString() } as typeof entry)
          : entry
      )
    );
    return dataSourceStore
      .get()
      .find((entry) => entry.id === dataSourceId) as TSecretScanningDataSource;
  }),
  useDeleteDataSource: fixtureMutation(({ dataSourceId }) => {
    const removed = dataSourceStore
      .get()
      .find((entry) => entry.id === dataSourceId) as TSecretScanningDataSource;
    dataSourceStore.update((entries) => entries.filter((entry) => entry.id !== dataSourceId));
    store.update((entries) =>
      entries.filter((entry) => !entry.resources.some((item) => item.dataSourceId === dataSourceId))
    );
    return removed;
  }),
  useDataSource: ({ dataSourceId }) => ({
    data: dataSourceStore.use().find((entry) => entry.id === dataSourceId),
    isPending: false,
    error: null
  }),
  useTriggerScan: fixtureMutation(({ dataSourceId, resourceId }) => {
    queueScans(dataSourceId, resourceId);
    return dataSourceStore
      .get()
      .find((entry) => entry.id === dataSourceId) as TSecretScanningDataSource;
  }),
  useResources: ({ dataSourceId }) => ({
    data: resourceStore.use().filter((entry) => entry.dataSourceId === dataSourceId),
    isPending: false,
    error: null
  }),
  useResourcesWithDetails: ({ dataSourceId, search, orderBy, orderDirection, offset, limit }) => {
    const findings = store.use();
    const scans = scanStore.use();
    const direction = orderDirection === OrderByDirection.ASC ? 1 : -1;
    const query = search?.toLowerCase() ?? "";
    const matched = resourceStore
      .use()
      .filter(
        (entry) => entry.dataSourceId === dataSourceId && entry.name.toLowerCase().includes(query)
      )
      .map((entry) => {
        const last = scans.find((scan) => scan.resourceId === entry.id);
        return {
          ...entry,
          lastScannedAt: last?.createdAt ?? "",
          lastScanStatus: last?.status ?? SecretScanningScanStatus.Queued,
          lastScanStatusMessage: last?.statusMessage ?? null,
          unresolvedFindings: findings.filter(
            (item) =>
              item.resources.some((resource) => resource.id === entry.id) &&
              item.status === SecretScanningFindingStatus.Unresolved
          ).length
        } as TSecretScanningResourceWithDetails;
      })
      .sort((a, b) => {
        const left = resourceSortKey[orderBy](a);
        const right = resourceSortKey[orderBy](b);
        if (left === right) return 0;
        return (left < right ? -1 : 1) * direction;
      });
    return {
      data: { resources: matched.slice(offset, offset + limit), totalCount: matched.length },
      isPending: false,
      error: null
    };
  },
  useAvailableResources: ({ dataSourceId }) => ({
    data: availableFor(
      dataSourceId,
      resourceStore.use().filter((entry) => entry.dataSourceId === dataSourceId)
    ),
    isPending: false,
    error: null,
    refetch: () => undefined
  }),
  useAddResource: fixtureMutation(({ dataSourceId, resourceName }) =>
    addResources(dataSourceId, [resourceName])
  ),
  useAddAllResources: fixtureMutation(({ dataSourceId }) =>
    addResources(
      dataSourceId,
      availableFor(
        dataSourceId,
        resourceStore.get().filter((entry) => entry.dataSourceId === dataSourceId)
      )
        .filter((entry) => !entry.isIncluded)
        .map((entry) => entry.name)
    )
  ),
  useRemoveResource: fixtureMutation(({ resourceId }) => {
    const removed = resourceStore.get().find((entry) => entry.id === resourceId);
    resourceStore.update((entries) => entries.filter((entry) => entry.id !== resourceId));
    scanStore.update((entries) => entries.filter((entry) => entry.resourceId !== resourceId));
    store.update((entries) =>
      entries.filter((entry) => !entry.resources.some((item) => item.id === resourceId))
    );
    return { id: resourceId, name: removed?.name ?? "" };
  }),
  useScans: ({ dataSourceId }) => {
    const ids = new Set(
      resourceStore
        .use()
        .filter((entry) => entry.dataSourceId === dataSourceId)
        .map((entry) => entry.id)
    );
    return {
      data: scanStore.use().filter((entry) => ids.has(entry.resourceId)),
      isPending: false,
      error: null
    };
  },
  useUpdateFindings: fixtureMutation((updates) => {
    store.update((entries) =>
      entries.map((entry) => {
        const update = updates.find((item) => item.findingId === entry.id);
        return update
          ? { ...entry, status: update.status, triageComment: update.triageComment ?? null }
          : entry;
      })
    );
    return store
      .get()
      .find((entry) => entry.id === updates[0]?.findingId) as TSecretScanningFinding;
  })
};

export const secretScanningDemoCounts = () => ({
  dataSourcesCount: dataSourceStore.get().length,
  resourcesCount: resourceStore.get().length,
  findingsCount: store.get().length,
  projectsCount: 1
});
