import { useRouterState } from "@tanstack/react-router";

import type { TAnthropicModel, TOrgAiConfig } from "@app/hooks/api/ai/types";
import type { TAvailableAppConnection } from "@app/hooks/api/appConnections/types";
import type { TCertManagerLegacyInstance } from "@app/hooks/api/certManagerInstance";
import { ExternalKmsProvider, type Kms, type KmsListEntry } from "@app/hooks/api/kms/types";
import type { TMcpConnection, TRevokeMcpConnectionDTO } from "@app/hooks/api/mcpConnections/types";
import type { TSubOrganization } from "@app/hooks/api/subOrganizations/types";

import { V4_DEMO_ORG_ID } from "../../mode";
import { createFixtureStore, fixtureMutation } from "../fixture-store";
import type { OrgSettingsAdapter } from "./contract";

const ready = <T>(data: T) => ({ data, isPending: false, error: null });
const day = 24 * 3600 * 1000;
const demoGcpKeys = (gcpRegion: string) =>
  ["infisical", "shared"].map(
    (ring) => `projects/acme-demo/locations/${gcpRegion}/keyRings/${ring}/cryptoKeys/org-data`
  );
const at = (daysAgo: number) => new Date(Date.now() - daysAgo * day).toISOString();

const SCENARIOS = ["default", "empty", "stressed"] as const;
type Scenario = (typeof SCENARIOS)[number];
const useScenario = () =>
  useRouterState({
    select: (state) => {
      const value = (state.location.search as { scenario?: unknown }).scenario;
      return SCENARIOS.find((scenario) => scenario === value) ?? "default";
    }
  });

const REVOKED_ANTHROPIC_CONNECTION = "8d3f2a61-7c4e-4b19-a5d0-6e2b9c1f4a07";
const ANTHROPIC_CONNECTIONS: TAvailableAppConnection[] = [
  { id: "5b1e9c74-2a3d-4f86-b0c1-7d4e8a2f6c19", name: "anthropic-platform", projectId: null },
  { id: REVOKED_ANTHROPIC_CONNECTION, name: "anthropic-revoked-key", projectId: null }
];
const STRESSED_ANTHROPIC_CONNECTIONS: TAvailableAppConnection[] = [
  {
    id: "e2c7a9b3-4d15-4f60-8b2e-1a9c3d7f5e48",
    name: "anthropic-shared-platform-engineering-and-security-review-workloads-eu-central",
    projectId: null
  },
  ...Array.from({ length: 24 }, (_, index) => ({
    id: `0c4b8e2d-1f6a-4d39-9e7b-${String(index).padStart(12, "0")}`,
    name: `anthropic-team-${index + 1}-production-approvals`,
    projectId: null
  }))
];
const ANTHROPIC_MODELS: TAnthropicModel[] = [
  {
    id: "claude-opus-4-5-20251101",
    displayName: "Claude Opus 4.5",
    family: "opus",
    createdAt: "2025-11-01T00:00:00Z"
  },
  {
    id: "claude-sonnet-4-5-20250929",
    displayName: "Claude Sonnet 4.5",
    family: "sonnet",
    createdAt: "2025-09-29T00:00:00Z"
  },
  {
    id: "claude-sonnet-4-20250514",
    displayName: "Claude Sonnet 4",
    family: "sonnet",
    createdAt: "2025-05-14T00:00:00Z"
  },
  {
    id: "claude-haiku-4-5-20251001",
    displayName: "Claude Haiku 4.5",
    family: "haiku",
    createdAt: "2025-10-01T00:00:00Z"
  }
];
const aiConfig = createFixtureStore<Record<Scenario, TOrgAiConfig | null>>({
  default: {
    connectionId: ANTHROPIC_CONNECTIONS[0].id,
    connectionName: ANTHROPIC_CONNECTIONS[0].name,
    model: "claude-sonnet-4-5-20250929"
  },
  empty: null,
  stressed: {
    connectionId: STRESSED_ANTHROPIC_CONNECTIONS[0].id,
    connectionName: STRESSED_ANTHROPIC_CONNECTIONS[0].name,
    model: "claude-sonnet-4-20250514"
  }
});

type StoredKms = KmsListEntry & { configuration: Record<string, unknown> };

const externalKms = createFixtureStore<StoredKms[]>([
  {
    id: "3f6c1d2e-8a4b-4c7d-9e1f-2a5b7c9d0e13",
    name: "production-aws-kms",
    description: "Encrypts organization data in us-east-1",
    isDisabled: false,
    createdAt: at(120),
    updatedAt: at(12),
    externalKms: { provider: ExternalKmsProvider.Aws, status: "Active", statusDetails: "" },
    configuration: {
      awsRegion: "us-east-1",
      kmsKeyId: "demo-aws-key-id",
      credential: {
        type: "assume-role",
        data: {
          assumeRoleArn: "arn:aws:iam::000000000000:role/InfisicalKmsDemo",
          externalId: ""
        }
      }
    }
  },
  {
    id: "8b2e4f6a-1c3d-4e5f-a7b9-0c1d2e3f4a58",
    name: "eu-gcp-kms",
    description: "",
    isDisabled: false,
    createdAt: at(40),
    updatedAt: at(40),
    externalKms: { provider: ExternalKmsProvider.Gcp, status: "Active", statusDetails: "" },
    configuration: {
      gcpRegion: "europe-west1",
      keyName: "projects/acme-demo/locations/europe-west1/keyRings/infisical/cryptoKeys/org-data"
    }
  },
  {
    id: "c4d7e9f1-2b3a-4c5d-8e6f-7a8b9c0d1e24",
    name: "payments-azure-key-vault",
    description: "Wraps project keys for the payments team",
    isDisabled: false,
    createdAt: at(9),
    updatedAt: at(9),
    externalKms: { provider: ExternalKmsProvider.Azure, status: "Active", statusDetails: "" },
    configuration: {
      credential: {
        type: "client-secret",
        data: {
          tenantId: "7f1c2a40-5b6d-4e8f-9a01-2b3c4d5e6f70",
          clientId: "0a9b8c7d-6e5f-4a3b-8c2d-1e0f9a8b7c6d"
        }
      },
      vaultBaseUrl: "https://acme-payments.vault.azure.net",
      keyName: "infisical-kms"
    }
  }
]);

const toKms = (entry: StoredKms): Kms => ({
  id: entry.id,
  name: entry.name,
  description: entry.description,
  orgId: V4_DEMO_ORG_ID,
  externalKms: {
    id: `ext-${entry.id}`,
    status: entry.externalKms.status,
    statusDetails: entry.externalKms.statusDetails,
    provider: entry.externalKms.provider,
    configuration: entry.configuration
  }
});

const subOrganizations = createFixtureStore<(TSubOrganization & { isMember: boolean })[]>(
  [
    ["platform-engineering", "Platform Engineering", 210, true],
    ["payments", "Payments", 160, true],
    ["data-science", "Data Science", 95, false],
    ["acme-europe", "Acme Europe", 60, false],
    ["mobile", "Mobile", 21, true]
  ].map(([slug, name, daysAgo, isMember]) => ({
    id: `sub-${slug}`,
    slug: slug as string,
    name: name as string,
    createdAt: at(daysAgo as number),
    updatedAt: at(daysAgo as number),
    parentOrgId: V4_DEMO_ORG_ID,
    isMember: isMember as boolean
  }))
);

const legacyInstances = createFixtureStore<TCertManagerLegacyInstance[]>([
  {
    id: "cert-manager",
    name: "Certificate Manager",
    slug: "certificate-manager",
    createdAt: at(300),
    certificateCount: 148,
    syncCount: 6,
    alertCount: 3,
    isActive: true
  },
  {
    id: "cert-manager-legacy",
    name: "Internal PKI (legacy)",
    slug: "internal-pki-legacy",
    createdAt: at(520),
    certificateCount: 37,
    syncCount: 0,
    alertCount: 1,
    isActive: false
  }
]);

const rename = (name: string) => name.trim();

const hoursAgo = (hours: number) => new Date(Date.now() - hours * 3600 * 1000).toISOString();
const DESCRIBE = ["secrets:describe"];
const READ = ["secrets:describe", "secrets:read"];
const FULL = ["secrets:describe", "secrets:read", "secrets:write"];
const CERTIFICATES_READ = ["certificate-manager:read"];
const CERTIFICATES_FULL = ["certificate-manager:read", "certificate-manager:write"];
const mcpUser = (id: string, firstName: string, lastName: string, email: string) => ({
  id,
  email,
  username: email,
  firstName,
  lastName
});
const MCP_CONNECTIONS: TMcpConnection[] = [
  {
    id: "c41f0b7e-2d6a-4e93-8b15-7a0c9e3d1f62",
    clientId: "mcp_client_5f2a9c1e7b",
    clientName: "Claude Code",
    scopes: [...FULL, ...CERTIFICATES_FULL],
    createdAt: at(21),
    lastUsedAt: hoursAgo(0.2),
    isOrgMember: true,
    user: mcpUser("u-1", "Maya", "Okafor", "maya.okafor@acme.dev")
  },
  {
    id: "7e2b9d14-5c0f-4a68-9d3e-1b6f8a2c4e07",
    clientId: "mcp_client_8d41e0a3f6",
    clientName: "Cursor",
    scopes: READ,
    createdAt: at(45),
    lastUsedAt: hoursAgo(3),
    isOrgMember: true,
    user: mcpUser("u-2", "Daniel", "Reyes", "daniel.reyes@acme.dev")
  },
  {
    id: "2a6d8f03-9b1e-4c57-a2f4-6e0d3b9c7a18",
    clientId: "mcp_client_1c7f3b9d2e",
    clientName: "Visual Studio Code",
    scopes: DESCRIBE,
    createdAt: at(9),
    lastUsedAt: hoursAgo(26),
    isOrgMember: true,
    user: mcpUser("u-3", "Priya", "Natarajan", "priya.natarajan@acme.dev")
  },
  {
    id: "9f1c3e58-0d7b-4b26-8e4a-3c5f2d1a9b60",
    clientId: null,
    clientName: "ChatGPT",
    scopes: CERTIFICATES_READ,
    createdAt: at(60),
    lastUsedAt: at(6),
    isOrgMember: true,
    user: mcpUser("u-4", "Sam", "Lindqvist", "sam.lindqvist@acme.dev")
  },
  {
    id: "5d0e7a92-3f4b-4d18-b6c9-8a2e1f0c3d75",
    clientId: "mcp_client_4b9e2d7a1f",
    clientName: "Claude Desktop",
    scopes: FULL,
    createdAt: at(88),
    lastUsedAt: at(30),
    isOrgMember: false,
    user: mcpUser("u-5", "Jordan", "Blake", "jordan.blake@acme.dev")
  }
];
const STRESSED_CLIENTS = [
  "Claude Code",
  "Cursor",
  "Platform Engineering Internal Agent Runner for Production Incident Review (eu-central-1)",
  "Visual Studio Code",
  "ChatGPT",
  "Windsurf"
];
const STRESSED_FIRST_NAMES = [
  "Amara",
  "Tomasz",
  "Leilani",
  "Kenji",
  "Ines",
  "Oluwaseun",
  "Freya",
  "Mateo"
];
const STRESSED_LAST_NAMES = [
  "Haddad",
  "Kowalczyk",
  "Kealoha",
  "Watanabe",
  "Moreau",
  "Adeyemi",
  "Lindgren",
  "Castillo",
  "Novak"
];
const STRESSED_MCP_CONNECTIONS: TMcpConnection[] = Array.from({ length: 64 }, (_, index) => {
  const longName = index % 7 === 0;
  return {
    id: `b3e8f1a0-6c2d-4f59-9a7e-${String(index).padStart(12, "0")}`,
    clientId:
      index % 5 === 3
        ? null
        : `mcp_client_${(index * 7919).toString(16).padStart(10, "0")}_shared_workstation_pool`,
    clientName: STRESSED_CLIENTS[index % STRESSED_CLIENTS.length],
    scopes: [FULL, READ, DESCRIBE][index % 3],
    createdAt: at(10 + index * 3),
    lastUsedAt: hoursAgo(index * 5 + 0.5),
    isOrgMember: index % 9 !== 4,
    user: longName
      ? mcpUser(
          `s-${index}`,
          "Alexandria-Konstantina",
          "Vandenberghe-Montgomery",
          `alexandria.konstantina.vandenberghe-montgomery+${index}@platform-engineering.acme-holdings.example`
        )
      : mcpUser(
          `s-${index}`,
          STRESSED_FIRST_NAMES[index % STRESSED_FIRST_NAMES.length],
          STRESSED_LAST_NAMES[index % STRESSED_LAST_NAMES.length],
          `${STRESSED_FIRST_NAMES[index % STRESSED_FIRST_NAMES.length].toLowerCase()}.${STRESSED_LAST_NAMES[index % STRESSED_LAST_NAMES.length].toLowerCase()}${index}@acme.dev`
        )
  };
});
const mcpConnections = createFixtureStore<Record<Scenario, TMcpConnection[]>>({
  default: MCP_CONNECTIONS,
  empty: [],
  stressed: STRESSED_MCP_CONNECTIONS
});
const mcpMemberName = ({ firstName, lastName, username, email }: TMcpConnection["user"]) =>
  [firstName, lastName].filter(Boolean).join(" ") || username || email || "";

export const orgSettingsDemo: OrgSettingsAdapter = {
  useEntitlements: () => ready({ enforceMfa: true, externalKms: true, subOrganization: true }),

  useExternalKmsList: () => ready(externalKms.use()),
  useExternalKms: ({ kmsId }) => {
    const entry = externalKms.use().find((item) => item.id === kmsId);
    return ready(entry ? toKms(entry) : undefined);
  },
  useAddExternalKms: fixtureMutation(({ name, description, configuration }) => {
    const created: StoredKms = {
      id: crypto.randomUUID(),
      name: rename(name) || `${configuration.type}-kms`,
      description: description ?? "",
      isDisabled: false,
      createdAt: at(0),
      updatedAt: at(0),
      externalKms: { provider: configuration.type, status: "Active", statusDetails: "" },
      configuration: configuration.inputs as Record<string, unknown>
    };
    externalKms.update((list) => [...list, created]);
    return created;
  }),
  useUpdateExternalKms: fixtureMutation(({ kmsId, name, description, configuration }) => {
    externalKms.update((list) =>
      list.map((entry) =>
        entry.id === kmsId
          ? {
              ...entry,
              name: name ? rename(name) : entry.name,
              description: description ?? entry.description,
              configuration: configuration
                ? { ...entry.configuration, ...(configuration.inputs as Record<string, unknown>) }
                : entry.configuration,
              updatedAt: at(0)
            }
          : entry
      )
    );
    return {};
  }),
  useRemoveExternalKms: fixtureMutation(({ kmsId }) => {
    externalKms.update((list) => list.filter((entry) => entry.id !== kmsId));
    return {};
  }),
  useFetchGcpKeys: fixtureMutation(({ gcpRegion }) => ({ keys: demoGcpKeys(gcpRegion) })),
  useSavedGcpKeys: (params) =>
    params
      ? ready({ keys: demoGcpKeys(params.gcpRegion) })
      : { data: undefined, isPending: true, error: null },

  useSubOrganizations: ({ search, offset = 0, limit = 20, isAccessible, orderDirection }) => {
    const all = subOrganizations.use();
    const needle = search?.toLowerCase() ?? "";
    const matching = all
      .filter((entry) => (isAccessible ? entry.isMember : true))
      .filter((entry) => entry.name.toLowerCase().includes(needle))
      .sort((a, b) =>
        orderDirection === "desc" ? b.name.localeCompare(a.name) : a.name.localeCompare(b.name)
      );
    return ready({
      organizations: matching.slice(offset, offset + limit),
      totalCount: matching.length
    });
  },
  useCreateSubOrganization: fixtureMutation(({ name, slug }) => {
    const organization = {
      id: `sub-${crypto.randomUUID()}`,
      name: rename(name),
      slug: slug || name.toLowerCase().replace(/[^a-z0-9]+/g, "-"),
      createdAt: at(0),
      updatedAt: at(0),
      parentOrgId: V4_DEMO_ORG_ID
    };
    subOrganizations.update((list) => [...list, { ...organization, isMember: true }]);
    return { organization };
  }),
  useUpdateSubOrganization: fixtureMutation(({ subOrgId, name, slug }) => {
    subOrganizations.update((list) =>
      list.map((entry) =>
        entry.id === subOrgId
          ? { ...entry, name: name ? rename(name) : entry.name, slug: slug || entry.slug }
          : entry
      )
    );
    return {};
  }),
  useDeleteSubOrganization: fixtureMutation(({ subOrgId }) => {
    subOrganizations.update((list) => list.filter((entry) => entry.id !== subOrgId));
    return {};
  }),
  useJoinSubOrganization: fixtureMutation(({ subOrgId }) => {
    subOrganizations.update((list) =>
      list.map((entry) => (entry.id === subOrgId ? { ...entry, isMember: true } : entry))
    );
    return {};
  }),

  useCertManagerLegacyInstances: () => {
    const instances = legacyInstances.use();
    return ready({
      activeProjectId: instances.find((entry) => entry.isActive)?.id ?? null,
      instances
    });
  },
  useSetCertManagerActiveProject: fixtureMutation((projectId) => {
    legacyInstances.update((list) =>
      list.map((entry) => ({ ...entry, isActive: entry.id === projectId }))
    );
    return {};
  }),
  useExportCertManagerProject: fixtureMutation(({ sourceProjectId }) => {
    const source = legacyInstances.get().find((entry) => entry.id === sourceProjectId);
    const active = legacyInstances.get().find((entry) => entry.isActive);
    return {
      sourceProjectId,
      destinationProjectId: active?.id ?? "",
      skippedCertificateProfiles: 0,
      exportedCertificateAuthorities: source ? 2 : 0,
      renamedCertificateAuthorities: [],
      exportedCertificatePolicies: source ? 3 : 0,
      renamedCertificatePolicies: [],
      exportedCertificateProfiles: source ? 4 : 0,
      renamedCertificateProfiles: []
    };
  }),
  useDeleteCertManagerProject: fixtureMutation(({ projectId }) => {
    legacyInstances.update((list) => list.filter((entry) => entry.id !== projectId));
    return {};
  }),

  useCreateMicrosoftTeamsIntegration: fixtureMutation(() => ({})),

  useAiConfig: () => {
    const scenario = useScenario();
    const stored = aiConfig.use();
    return { ...ready(stored[scenario]), refetch: async () => undefined };
  },
  useAnthropicConnections: () => {
    const scenario = useScenario();
    if (scenario === "empty") return ready([]);
    return ready(scenario === "stressed" ? STRESSED_ANTHROPIC_CONNECTIONS : ANTHROPIC_CONNECTIONS);
  },
  useAnthropicModels: (connectionId) => {
    if (!connectionId) return { data: undefined, isPending: false, error: null };
    if (connectionId === REVOKED_ANTHROPIC_CONNECTION)
      return {
        data: undefined,
        isPending: false,
        error: new Error("Couldn't list this connection's models. Check its API key.")
      };
    return ready(ANTHROPIC_MODELS);
  },
  useUpdateAiConfig: () => {
    const scenario = useScenario();
    return {
      isPending: false,
      mutateAsync: async ({ connectionId, model }) => {
        const connection = [...ANTHROPIC_CONNECTIONS, ...STRESSED_ANTHROPIC_CONNECTIONS].find(
          (entry) => entry.id === connectionId
        );
        const next =
          connectionId && model
            ? { connectionId, connectionName: connection?.name ?? "anthropic", model }
            : null;
        aiConfig.update((stored) => ({ ...stored, [scenario]: next }));
        return next;
      }
    };
  },
  useMcpConnections: ({ offset, limit, search }) => {
    const scenario = useScenario();
    const needle = search?.trim().toLowerCase() ?? "";
    const matching = mcpConnections
      .use()
      [scenario].filter((entry) =>
        [mcpMemberName(entry.user), entry.user.email ?? "", entry.clientName].some((value) =>
          value.toLowerCase().includes(needle)
        )
      )
      .sort((a, b) => b.lastUsedAt.localeCompare(a.lastUsedAt));
    return {
      ...ready({
        connections: matching.slice(offset, offset + limit),
        totalCount: matching.length
      }),
      refetch: async () => undefined
    };
  },
  useRevokeMcpConnection: () => {
    const scenario = useScenario();
    return fixtureMutation(({ connectionId }: TRevokeMcpConnectionDTO) => {
      const connection = mcpConnections.get()[scenario].find((entry) => entry.id === connectionId);
      if (!connection) throw new Error("Connection not found");
      mcpConnections.update((current) => ({
        ...current,
        [scenario]: current[scenario].filter((entry) => entry.id !== connectionId)
      }));
      return connection;
    })();
  }
};
