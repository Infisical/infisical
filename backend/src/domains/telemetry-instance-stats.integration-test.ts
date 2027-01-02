/* eslint-disable no-restricted-properties -- seeds every counted table, the approval ones included */
import { TableName } from "@app/db/schemas";

import { AgentVaultInstanceCountStore } from "./agent-vault/agent-vault/ee/data-access/agent-vault-instance-count-store";
import { CertManagerInstanceCountStore } from "./certificates/cert-manager/ce/data-access/cert-manager-instance-count-store";
import { CodeSigningInstanceCountStore } from "./certificates/code-signing/ce/data-access/code-signing-instance-count-store";
import { KmsInstanceCountStore } from "./kms/kms/ce/data-access/kms-instance-count-store";
import { poolStoreConnection } from "./lib/data-access";
import { setupIntegration } from "./lib/testing/integration";
import { PamInstanceCountStore } from "./pam/pam/ee/data-access/pam-instance-count-store";
import { AccessControlInstanceCountStore } from "./platform/access-control/ce/data-access/access-control-instance-count-store";
import { AppConnectionsInstanceCountStore } from "./platform/app-connections/ce/data-access/app-connections-instance-count-store";
import { ApprovalsInstanceCountStore } from "./platform/approvals/ce/data-access/approvals-instance-count-store";
import { AuditLogStorageInstanceCountStore } from "./platform/audit-log-storage/ee/data-access/audit-log-storage-instance-count-store";
import { GatewayInstanceCountStore } from "./platform/gateway/ee/data-access/gateway-instance-count-store";
import { MachineIdentitiesInstanceCountStore } from "./platform/machine-identities/ce/data-access/machine-identities-instance-count-store";
import { ProjectsInstanceCountStore } from "./platform/projects/ce/data-access/projects-instance-count-store";
import { InstanceStatsService } from "./platform/telemetry-reporting/ce/services/instance-stats/service";
import { UserAccountsInstanceCountStore } from "./platform/user-accounts/ce/data-access/user-accounts-instance-count-store";
import { UserFederationInstanceCountStore } from "./platform/user-federation/ee/data-access/user-federation-instance-count-store";
import { SecretsInstanceCountStore } from "./secrets-manager/secrets/ce/data-access/secrets-instance-count-store";

const COUNTED_TABLES = [
  TableName.AgentVaultAccessBundle,
  TableName.AgentVaultService,
  TableName.Organization,
  TableName.AppConnection,
  TableName.ApprovalPolicies,
  TableName.AuditLogStream,
  TableName.Certificate,
  TableName.CertificateAuthority,
  TableName.DynamicSecret,
  TableName.Environment,
  TableName.GatewayV2,
  TableName.Groups,
  TableName.HoneyToken,
  TableName.Identity,
  TableName.IdentityAliCloudAuth,
  TableName.IdentityAwsAuth,
  TableName.IdentityAzureAuth,
  TableName.IdentityGcpAuth,
  TableName.IdentityJwtAuth,
  TableName.IdentityKubernetesAuth,
  TableName.IdentityLdapAuth,
  TableName.IdentityOciAuth,
  TableName.IdentityOidcAuth,
  TableName.IdentitySpiffeAuth,
  TableName.IdentityTlsCertAuth,
  TableName.IdentityTokenAuth,
  TableName.IdentityUniversalAuth,
  TableName.Integration,
  TableName.KmipClient,
  TableName.LdapConfig,
  TableName.Membership,
  TableName.OidcConfig,
  TableName.PamAccount,
  TableName.PamAccountTemplate,
  TableName.PamResource,
  TableName.PkiAcmeEnrollmentConfig,
  TableName.PkiAlertsV2,
  TableName.PkiApiEnrollmentConfig,
  TableName.PkiApplication,
  TableName.PkiCertificatePolicy,
  TableName.PkiCertificateProfile,
  TableName.PkiDiscoveryConfig,
  TableName.PkiEstEnrollmentConfig,
  TableName.PkiScepEnrollmentConfig,
  TableName.PkiSigners,
  TableName.PkiSync,
  TableName.Project,
  TableName.ProxiedService,
  TableName.Role,
  TableName.SamlConfig,
  TableName.ScimToken,
  TableName.Secret,
  TableName.SecretRotationV2,
  TableName.SecretSync,
  TableName.SecretV2,
  TableName.Users,
  TableName.Webhook,
  TableName.AgentVaultProxy
];

// Values the counts filter or group on.
const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const alternate = <T>(values: T[], row: number) => values[row % values.length];
const firstIdOf = (table: TableName) => COUNTED_TABLES.indexOf(table) * 1000 + 1;

const OVERRIDES: Partial<Record<TableName, (row: number) => Record<string, unknown>>> = {
  [TableName.AgentVaultProxy]: (row) => ({
    type: alternate(["proxy", "proxy", "mcp-gateway"], row),
    hosting: row % 5 === 0 ? "managed" : "self-hosted",
    enabled: row % 10 === 0,
    pollInterval: 60,
    heartbeat: row % 4 === 0 ? new Date() : null
  }),
  [TableName.AgentVaultService]: (row) => ({ credentialType: "bearer", sessionId: row === 0 ? id(1) : null }),
  [TableName.ApprovalPolicies]: (row) => ({
    type: alternate(["secret-change", "secret-change", "secret-access"], row)
  }),
  [TableName.GatewayV2]: (row) => ({
    heartbeatTTL: 60,
    relayId: id(1),
    heartbeat: row % 3 === 0 ? new Date() : null
  }),
  [TableName.Membership]: (row) => ({
    scope: "organization",
    status: row === 0 ? "invited" : "accepted",
    actorUserId: id(row + 1),
    scopeOrgId: id(firstIdOf(TableName.Organization) + (row % 2))
  }),
  [TableName.PamAccount]: (row) => ({ templateId: id(firstIdOf(TableName.PamAccountTemplate) + (row % 2)) }),
  [TableName.PamAccountTemplate]: (row) => ({ type: alternate(["ssh", "windows-ad"], row) }),
  [TableName.Project]: (row) => ({
    type: alternate(["secret-manager", "kms"], row),
    orgId: id(firstIdOf(TableName.Organization) + (row % 3))
  }),
  [TableName.ProxiedService]: (row) => ({ lastUsedAt: row % 2 === 0 ? new Date() : null }),
  [TableName.Role]: (row) => ({
    slug: row === 0 ? "admin" : `custom-${row}`,
    projectId: row % 3 === 0 ? id(1) : null
  }),
  [TableName.Integration]: (row) => ({ integration: alternate(["github", "vercel"], row) }),
  [TableName.PkiSync]: (row) => ({ destination: alternate(["chef", "aws-certificate-manager"], row) }),
  [TableName.SecretSync]: (row) => ({ destination: alternate(["github", "aws-parameter-store"], row) })
};

type TColumn = { column_name: string; data_type: string; udt_name: string; character_maximum_length: number | null };

const sampleValue = ({ data_type: type, column_name: name, character_maximum_length: max }: TColumn, n: number) => {
  switch (type) {
    case "uuid":
      return id(n);
    case "boolean":
      return false;
    case "integer":
    case "bigint":
    case "smallint":
    case "numeric":
      return n;
    case "timestamp with time zone":
    case "date":
      return new Date();
    case "bytea":
      return Buffer.from("x");
    case "json":
    case "jsonb":
      return "{}";
    case "ARRAY":
      return [];
    default:
      return `${name}-${n}`.slice(-(max ?? 255));
  }
};

// Dashboards and past reports read these names, so a change here is a change to what PostHog receives.
const EXPECTED_STATS = {
  users: 56,
  identities: 14,
  projects: 47,
  secrets: 107,
  organizations: 3,
  organizationNames: ["name-2001", "name-2002", "name-2003"],
  environments: 10,
  secretSyncs: 54,
  appConnections: 4,
  integrations: 28,
  certificateAuthorities: 8,
  certificates: 7,
  certificatePolicies: 40,
  certificateProfiles: 41,
  pkiApplications: 39,
  pkiSyncs: 46,
  pkiSigners: 45,
  pkiDiscoveryConfigs: 42,
  pkiAlerts: 37,
  pkiEnrollmentMethods: 161,
  pkiEnrollmentMethodBreakdown: { est: 43, api: 38, acme: 36, scep: 44 },
  pkiSyncBreakdown: { chef: 23, "aws-certificate-manager": 23 },
  dynamicSecrets: 9,
  identityAuthMethods: 273,
  identityAuthMethodBreakdown: {
    "universal-auth": 27,
    "token-auth": 26,
    "kubernetes-auth": 20,
    "gcp-auth": 18,
    "aws-auth": 16,
    "azure-auth": 17,
    "oci-auth": 22,
    "oidc-auth": 23,
    "jwt-auth": 19,
    "ldap-auth": 21,
    "alicloud-auth": 15,
    "tls-cert-auth": 25,
    "spiffe-auth": 24
  },
  groups: 12,
  secretApprovalPolicies: 4,
  activeGateways: 4,
  samlConfigs: 50,
  oidcConfigs: 32,
  ldapConfigs: 30,
  scimTokens: 51,
  auditLogStreams: 6,
  secretRotations: 53,
  webhooks: 57,
  customProjectRoles: 16,
  customOrgRoles: 32,
  kmipClients: 29,
  pamResources: 35,
  pamAccounts: 33,
  pamAccountTypeBreakdown: { ssh: 17, "windows-ad": 16 },
  accessApprovalPolicies: 1,
  honeyTokens: 13,
  proxiedServices: 48,
  proxiedServicesUsedLast7Days: 24,
  agentVaultProxies: 31,
  activeAgentVaultProxies: 8,
  agentVaultMcpGateways: 15,
  activeAgentVaultMcpGateways: 4,
  enabledManagedAgentVaultMcpGateways: 6,
  agentVaultAccessBundles: 1,
  agentVaultServices: 1,
  integrationBreakdown: { vercel: 14, github: 14 },
  projectTypeBreakdown: { kms: 23, "secret-manager": 24 },
  secretSyncBreakdown: { github: 27, "aws-parameter-store": 27 },
  organizationBreakdown: [
    { orgId: "00000000-0000-4000-8000-000000002001", name: "name-2001", users: 15, projects: 16 },
    { orgId: "00000000-0000-4000-8000-000000002002", name: "name-2002", users: 15, projects: 16 },
    { orgId: "00000000-0000-4000-8000-000000002003", name: "name-2003", users: 0, projects: 15 }
  ],
  numberOfSecretOperationsMade: 1,
  numberOfSecretProcessed: 2
};

describe("InstanceStatsService.report on Postgres", () => {
  const h = setupIntegration({ freshDatabase: true });

  // Each table gets its own number of rows, so a count read from the wrong table shows up.
  const seedEveryCountedTable = async () => {
    await h.db.transaction(async (tx) => {
      // Only the counts matter here, so rows needn't be valid ones: foreign keys and checks are off.
      await tx.raw("SET LOCAL session_replication_role = replica");
      await tx.raw(`DO $$ DECLARE c record; BEGIN
        FOR c IN SELECT conrelid::regclass AS tbl, conname FROM pg_constraint
          WHERE contype = 'c' AND coninhcount = 0 AND connamespace = 'public'::regnamespace
        LOOP EXECUTE format('ALTER TABLE %s DROP CONSTRAINT %I', c.tbl, c.conname); END LOOP;
      END $$`);
      for (const [index, table] of COUNTED_TABLES.entries()) {
        // eslint-disable-next-line no-await-in-loop
        const { rows: columns } = await tx.raw<{ rows: TColumn[] }>(
          `SELECT column_name, data_type, udt_name, character_maximum_length FROM information_schema.columns
           WHERE table_schema = 'public' AND table_name = ? AND is_generated = 'NEVER'
             AND ((is_nullable = 'NO' AND column_default IS NULL) OR column_name = 'id')`,
          [table]
        );
        const rows = Array.from({ length: index + 1 }, (_, i) => ({
          ...Object.fromEntries(
            columns.map((column) => [column.column_name, sampleValue(column, index * 1000 + i + 1)])
          ),
          ...OVERRIDES[table]?.(i)
        }));
        // eslint-disable-next-line no-await-in-loop
        await tx(table).insert(rows);
      }
    });
  };

  test("should report the counts every domain holds", async () => {
    // Setup
    await seedEveryCountedTable();
    const connection = poolStoreConnection(h.db, () => h.db);
    const recordInstanceStats = vi.fn();
    const service = new InstanceStatsService(
      {
        userAccounts: new UserAccountsInstanceCountStore(connection),
        machineIdentities: new MachineIdentitiesInstanceCountStore(connection),
        accessControl: new AccessControlInstanceCountStore(connection),
        projects: new ProjectsInstanceCountStore(connection),
        userFederation: new UserFederationInstanceCountStore(connection),
        auditLogStorage: new AuditLogStorageInstanceCountStore(connection),
        appConnections: new AppConnectionsInstanceCountStore(connection),
        approvals: new ApprovalsInstanceCountStore(connection),
        gateway: new GatewayInstanceCountStore(connection),
        secrets: new SecretsInstanceCountStore(connection),
        certManager: new CertManagerInstanceCountStore(connection),
        codeSigning: new CodeSigningInstanceCountStore(connection),
        kms: new KmsInstanceCountStore(connection),
        pam: new PamInstanceCountStore(connection),
        agentVault: new AgentVaultInstanceCountStore(connection)
      },
      { listAllOrgNames: () => h.db(TableName.Organization).select("id", "name", "rootOrgId") } as never,
      { getSettings: async () => ({ instanceId: "instance-1" }) } as never,
      {
        getTotals: async () => ({ numberOfSecretOperationsMade: 1, numberOfSecretProcessed: 2 }),
        reset: vi.fn(),
        countEvent: vi.fn()
      },
      { recordInstanceStats } as never,
      undefined
    );

    // Action
    await service.report();

    // Assert
    expect(recordInstanceStats).toHaveBeenCalledWith({ instanceId: "instance-1", stats: EXPECTED_STATS });
  });
});
