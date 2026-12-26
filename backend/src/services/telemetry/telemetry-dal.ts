import { TDbClient } from "@app/db";
import { AccessScope, OrgMembershipRole, ProjectMembershipRole, TableName } from "@app/db/schemas";
import { buildGatewayReachableSql } from "@app/domains/platform/gateway/ce/module";
import { AgentVaultProxyHosting, AgentVaultProxyType } from "@app/ee/services/agent-vault/agent-vault-enums";
import { DatabaseError } from "@app/lib/errors";
import { ApprovalPolicyType } from "@app/services/approval-policy/approval-policy-enums";

const BUILT_IN_ROLE_SLUGS = [...Object.values(OrgMembershipRole), ...Object.values(ProjectMembershipRole)] as string[];

export type TTelemetryDALFactory = ReturnType<typeof telemetryDALFactory>;

const IDENTITY_AUTH_TABLE_MAP: Record<string, string> = {
  "universal-auth": TableName.IdentityUniversalAuth,
  "token-auth": TableName.IdentityTokenAuth,
  "kubernetes-auth": TableName.IdentityKubernetesAuth,
  "gcp-auth": TableName.IdentityGcpAuth,
  "aws-auth": TableName.IdentityAwsAuth,
  "azure-auth": TableName.IdentityAzureAuth,
  "oci-auth": TableName.IdentityOciAuth,
  "oidc-auth": TableName.IdentityOidcAuth,
  "jwt-auth": TableName.IdentityJwtAuth,
  "ldap-auth": TableName.IdentityLdapAuth,
  "alicloud-auth": TableName.IdentityAliCloudAuth,
  "tls-cert-auth": TableName.IdentityTlsCertAuth,
  "spiffe-auth": TableName.IdentitySpiffeAuth
};

const PKI_ENROLLMENT_TABLE_MAP: Record<string, string> = {
  est: TableName.PkiEstEnrollmentConfig,
  api: TableName.PkiApiEnrollmentConfig,
  acme: TableName.PkiAcmeEnrollmentConfig,
  scep: TableName.PkiScepEnrollmentConfig
};

const countTable = async (db: TDbClient, table: TableName) => {
  const result = (await db(table).count().first())?.count as string;
  return parseInt(result || "0", 10);
};

export const telemetryDALFactory = (db: TDbClient) => {
  // Self-hosted only, so the counts mean what they did before every project got a managed MCP gateway.
  const countAgentVaultProxiesOfType = async (type: AgentVaultProxyType, { isActive = false } = {}) => {
    const query = db(TableName.AgentVaultProxy).where({ type, hosting: AgentVaultProxyHosting.SelfHosted });
    if (isActive) {
      void query.whereNotNull("heartbeat").whereRaw(`"heartbeat" > NOW() - make_interval(secs => "pollInterval" * 3)`);
    }
    const result = (await query.count().first())?.count as string;
    return parseInt(result || "0", 10);
  };

  const getTelemetryInstanceStats = async () => {
    try {
      const [
        users,
        identities,
        projects,
        legacySecrets,
        v2Secrets,
        environments,
        secretSyncs,
        appConnections,
        integrations,
        certificateAuthorities,
        certificates,
        certificatePolicies,
        certificateProfiles,
        pkiApplications,
        pkiSyncs,
        pkiSigners,
        pkiDiscoveryConfigs,
        pkiAlerts,
        dynamicSecrets,
        groups,
        secretApprovalPolicies,
        // new counts
        samlConfigs,
        oidcConfigs,
        ldapConfigs,
        scimTokens,
        auditLogStreams,
        secretRotations,
        webhooks,
        customProjectRoles,
        customOrgRoles,
        kmipClients,
        pamResources,
        pamAccounts,
        accessApprovalPolicies,
        honeyTokens,
        proxiedServices,
        proxiedServicesUsedLast7Days,
        agentVaultProxies,
        activeAgentVaultProxies,
        agentVaultMcpGateways,
        activeAgentVaultMcpGateways,
        enabledManagedAgentVaultMcpGateways,
        agentVaultAccessBundles,
        agentVaultServices
      ] = await Promise.all([
        (async () => {
          const result = (await db(TableName.Users).where({ isGhost: false }).count().first())?.count as string;
          return parseInt(result || "0", 10);
        })(),
        countTable(db, TableName.Identity),
        (async () => {
          const result = (await db(TableName.Project).whereNull("deleteAfter").count().first())?.count as string;
          return parseInt(result || "0", 10);
        })(),
        countTable(db, TableName.Secret),
        countTable(db, TableName.SecretV2),
        (async () => {
          const result = (
            await db(TableName.Environment)
              .join(TableName.Project, `${TableName.Environment}.projectId`, `${TableName.Project}.id`)
              .whereNull(`${TableName.Environment}.deleteAfter`)
              .whereNull(`${TableName.Project}.deleteAfter`)
              .count()
              .first()
          )?.count as string;
          return parseInt(result || "0", 10);
        })(),
        countTable(db, TableName.SecretSync),
        countTable(db, TableName.AppConnection),
        countTable(db, TableName.Integration),
        countTable(db, TableName.CertificateAuthority),
        (async () => {
          const result = (await db(TableName.Certificate).whereNull("deletedAt").count().first())?.count as string;
          return parseInt(result || "0", 10);
        })(),
        countTable(db, TableName.PkiCertificatePolicy),
        countTable(db, TableName.PkiCertificateProfile),
        countTable(db, TableName.PkiApplication),
        countTable(db, TableName.PkiSync),
        countTable(db, TableName.PkiSigners),
        countTable(db, TableName.PkiDiscoveryConfig),
        countTable(db, TableName.PkiAlertsV2),
        countTable(db, TableName.DynamicSecret),
        countTable(db, TableName.Groups),
        (async () => {
          const result = (
            await db(TableName.ApprovalPolicies).where({ type: ApprovalPolicyType.SecretChange }).count().first()
          )?.count as string;
          return parseInt(result || "0", 10);
        })(),
        // new counts
        countTable(db, TableName.SamlConfig),
        countTable(db, TableName.OidcConfig),
        countTable(db, TableName.LdapConfig),
        countTable(db, TableName.ScimToken),
        countTable(db, TableName.AuditLogStream),
        countTable(db, TableName.SecretRotationV2),
        countTable(db, TableName.Webhook),
        (async () => {
          const result = (
            await db(TableName.Role).whereNotNull("projectId").whereNotIn("slug", BUILT_IN_ROLE_SLUGS).count().first()
          )?.count as string;
          return parseInt(result || "0", 10);
        })(),
        (async () => {
          const result = (
            await db(TableName.Role).whereNull("projectId").whereNotIn("slug", BUILT_IN_ROLE_SLUGS).count().first()
          )?.count as string;
          return parseInt(result || "0", 10);
        })(),
        countTable(db, TableName.KmipClient),
        countTable(db, TableName.PamResource),
        countTable(db, TableName.PamAccount),
        (async () => {
          const result = (
            await db(TableName.ApprovalPolicies).where({ type: ApprovalPolicyType.SecretAccess }).count().first()
          )?.count as string;
          return parseInt(result || "0", 10);
        })(),
        countTable(db, TableName.HoneyToken),
        countTable(db, TableName.ProxiedService),
        (async () => {
          const result = (
            await db(TableName.ProxiedService)
              .whereNotNull("lastUsedAt")
              .whereRaw(`"lastUsedAt" > NOW() - INTERVAL '7 days'`)
              .count()
              .first()
          )?.count as string;
          return parseInt(result || "0", 10);
        })(),
        countAgentVaultProxiesOfType(AgentVaultProxyType.Proxy),
        countAgentVaultProxiesOfType(AgentVaultProxyType.Proxy, { isActive: true }),
        countAgentVaultProxiesOfType(AgentVaultProxyType.McpGateway),
        countAgentVaultProxiesOfType(AgentVaultProxyType.McpGateway, { isActive: true }),
        (async () => {
          const result = (
            await db(TableName.AgentVaultProxy)
              .where({ hosting: AgentVaultProxyHosting.Managed, enabled: true })
              .count()
              .first()
          )?.count as string;
          return parseInt(result || "0", 10);
        })(),
        countTable(db, TableName.AgentVaultAccessBundle),
        // A project's own services, not the ones sent with a session, so the count means what it did before they shared
        // a table.
        (async () => {
          const result = (await db(TableName.AgentVaultService).whereNull("sessionId").count().first())
            ?.count as string;
          return parseInt(result || "0", 10);
        })()
      ]);

      // Per-type identity auth method breakdown
      const identityAuthMethodEntries = Object.entries(IDENTITY_AUTH_TABLE_MAP);
      const identityAuthMethodsResult = await db.raw<{ rows: { count: string }[] }>(
        identityAuthMethodEntries.map(([, table]) => `SELECT COUNT(*)::text AS count FROM ${table}`).join(" UNION ALL ")
      );
      const identityAuthMethodBreakdown: Record<string, number> = {};
      let identityAuthMethods = 0;
      identityAuthMethodsResult.rows.forEach((row: { count: string }, idx: number) => {
        const count = parseInt(row.count || "0", 10);
        identityAuthMethods += count;
        if (count > 0) {
          identityAuthMethodBreakdown[identityAuthMethodEntries[idx][0]] = count;
        }
      });

      const activeGatewaysResult = (await db(TableName.GatewayV2).whereRaw(buildGatewayReachableSql()).count().first())
        ?.count as string;

      const activeGateways = parseInt(activeGatewaysResult || "0", 10);

      // Merge legacy `secrets` and `secrets_v2` counts. secrets_v2 is the active table;
      // legacy `secrets` only retains rows for projects that haven't been migrated.
      const secrets = legacySecrets + v2Secrets;

      // Integration type breakdown
      const integrationTypeRows = (await db(TableName.Integration)
        .select("integration")
        .count("* as count")
        .groupBy("integration")) as unknown as { integration: string; count: string }[];
      const integrationBreakdown: Record<string, number> = {};
      for (const row of integrationTypeRows) {
        integrationBreakdown[row.integration] = parseInt(String(row.count), 10);
      }

      // Project type breakdown
      const projectTypeRows = (await db(TableName.Project)
        .whereNull("deleteAfter")
        .select("type")
        .count("* as count")
        .groupBy("type")) as unknown as { type: string; count: string }[];
      const projectTypeBreakdown: Record<string, number> = {};
      for (const row of projectTypeRows) {
        projectTypeBreakdown[row.type] = parseInt(String(row.count), 10);
      }

      // Secret sync destination breakdown
      const syncDestinationRows = (await db(TableName.SecretSync)
        .select("destination")
        .count("* as count")
        .groupBy("destination")) as unknown as { destination: string; count: string }[];
      const secretSyncBreakdown: Record<string, number> = {};
      for (const row of syncDestinationRows) {
        secretSyncBreakdown[row.destination] = parseInt(String(row.count), 10);
      }

      // PKI enrollment method breakdown
      const pkiEnrollmentEntries = Object.entries(PKI_ENROLLMENT_TABLE_MAP);
      const pkiEnrollmentResult = await db.raw<{ rows: { method: string; count: string }[] }>(
        pkiEnrollmentEntries
          .map(([method, table]) => `SELECT '${method}' AS method, COUNT(*)::text AS count FROM ${table}`)
          .join(" UNION ALL ")
      );
      const pkiEnrollmentMethodBreakdown: Record<string, number> = {};
      let pkiEnrollmentMethods = 0;
      for (const row of pkiEnrollmentResult.rows) {
        const count = parseInt(row.count || "0", 10);
        pkiEnrollmentMethods += count;
        if (count > 0) {
          pkiEnrollmentMethodBreakdown[row.method] = count;
        }
      }

      // PKI sync destination breakdown
      const pkiSyncDestinationRows = (await db(TableName.PkiSync)
        .select("destination")
        .count("* as count")
        .groupBy("destination")) as unknown as { destination: string; count: string }[];
      const pkiSyncBreakdown: Record<string, number> = {};
      for (const row of pkiSyncDestinationRows) {
        pkiSyncBreakdown[row.destination] = parseInt(String(row.count), 10);
      }

      const pamAccountTypeRows = (await db(TableName.PamAccount)
        .join(TableName.PamAccountTemplate, `${TableName.PamAccount}.templateId`, `${TableName.PamAccountTemplate}.id`)
        .select({ type: `${TableName.PamAccountTemplate}.type` })
        .count("* as count")
        .groupBy(`${TableName.PamAccountTemplate}.type`)) as unknown as { type: string; count: string }[];
      const pamAccountTypeBreakdown: Record<string, number> = {};
      for (const row of pamAccountTypeRows) {
        pamAccountTypeBreakdown[row.type] = parseInt(String(row.count), 10);
      }

      // Per-org breakdown: orgId, name, user count, project count
      const organizationRows = await db(TableName.Organization).select("id", "name");
      const organizations = organizationRows.length;

      const orgUserRows = (await db(TableName.Membership)
        .select("scopeOrgId")
        .count("* as count")
        .where({ scope: AccessScope.Organization, status: "accepted" })
        .whereNotNull("actorUserId")
        .groupBy("scopeOrgId")) as unknown as { scopeOrgId: string; count: string }[];
      const orgUserMap = new Map(orgUserRows.map((r) => [r.scopeOrgId, parseInt(String(r.count), 10)]));

      const orgProjectRows = (await db(TableName.Project)
        .whereNull("deleteAfter")
        .select("orgId")
        .count("* as count")
        .groupBy("orgId")) as unknown as { orgId: string; count: string }[];
      const orgProjectMap = new Map(orgProjectRows.map((r) => [r.orgId, parseInt(String(r.count), 10)]));

      const organizationBreakdown = organizationRows.map((org) => ({
        orgId: org.id,
        name: org.name,
        users: orgUserMap.get(org.id) ?? 0,
        projects: orgProjectMap.get(org.id) ?? 0
      }));

      return {
        users,
        identities,
        projects,
        secrets,
        organizations,
        organizationNames: organizationRows.map(({ name }) => name),
        environments,
        secretSyncs,
        appConnections,
        integrations,
        certificateAuthorities,
        certificates,
        certificatePolicies,
        certificateProfiles,
        pkiApplications,
        pkiSyncs,
        pkiSigners,
        pkiDiscoveryConfigs,
        pkiAlerts,
        pkiEnrollmentMethods,
        pkiEnrollmentMethodBreakdown,
        pkiSyncBreakdown,
        dynamicSecrets,
        identityAuthMethods,
        identityAuthMethodBreakdown,
        groups,
        secretApprovalPolicies,
        activeGateways,
        samlConfigs,
        oidcConfigs,
        ldapConfigs,
        scimTokens,
        auditLogStreams,
        secretRotations,
        webhooks,
        customProjectRoles,
        customOrgRoles,
        kmipClients,
        pamResources,
        pamAccounts,
        pamAccountTypeBreakdown,
        accessApprovalPolicies,
        honeyTokens,
        proxiedServices,
        proxiedServicesUsedLast7Days,
        agentVaultProxies,
        activeAgentVaultProxies,
        agentVaultMcpGateways,
        activeAgentVaultMcpGateways,
        enabledManagedAgentVaultMcpGateways,
        agentVaultAccessBundles,
        agentVaultServices,
        integrationBreakdown,
        projectTypeBreakdown,
        secretSyncBreakdown,
        organizationBreakdown
      };
    } catch (error) {
      throw new DatabaseError({ error, name: "TelemetryInstanceStats" });
    }
  };

  return { getTelemetryInstanceStats };
};
