package store

import (
	"context"
	"strings"

	"github.com/jackc/pgx/v5"

	"github.com/infisical/api/internal/domain/platform/telemetry/models"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/pg"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

type postgres struct {
	conn pgtx.Conn
}

func NewPostgres(conn pgtx.Conn) Store { return &postgres{conn: conn} }

// A role with one of these slugs ships with the product; every other role is one a customer made.
const builtInRoleSlugs = `('admin', 'member', 'no-access', 'custom', 'viewer', 'cryptographic-operator', 'iac-operator', 'iac-planner')`

// Self-hosted proxies only, so the counts mean what they did before every project got a managed MCP gateway.
const (
	selfHostedProxies = `SELECT COUNT(*) FROM agent_vault_proxies WHERE hosting = 'self-hosted' AND type = `
	proxyIsActive     = ` AND heartbeat IS NOT NULL AND heartbeat > NOW() - make_interval(secs => "pollInterval" * 3)`
)

// TODO(port): gateway. The gateway domain owns what makes a gateway reachable (buildGatewayReachableSql).
const gatewayReachable = `(COALESCE(g."heartbeatTTL", 0) > 0 AND (
	(g."directAddress" IS NOT NULL AND g."directHeartbeat" IS NOT NULL
		AND g."directHeartbeat" + make_interval(secs => COALESCE(g."heartbeatTTL", 0) + 30) > NOW())
	OR (g."relayId" IS NOT NULL AND g.heartbeat IS NOT NULL
		AND g.heartbeat + make_interval(secs => COALESCE(g."heartbeatTTL", 0) + 30) > NOW())))`

var instanceCounts = []struct{ property, query string }{
	{"users", `SELECT COUNT(*) FROM users WHERE "isGhost" = false`},
	{"identities", `SELECT COUNT(*) FROM identities`},
	{"projects", `SELECT COUNT(*) FROM projects`},
	// secrets_v2 is the active table; secrets keeps rows only for projects that were never migrated.
	{"secrets", `SELECT (SELECT COUNT(*) FROM secrets) + (SELECT COUNT(*) FROM secrets_v2)`},
	{"environments", `SELECT COUNT(*) FROM project_environments WHERE "deleteAfter" IS NULL`},
	{"secretSyncs", `SELECT COUNT(*) FROM secret_syncs`},
	{"appConnections", `SELECT COUNT(*) FROM app_connections`},
	{"integrations", `SELECT COUNT(*) FROM integrations`},
	{"certificateAuthorities", `SELECT COUNT(*) FROM certificate_authorities`},
	{"certificates", `SELECT COUNT(*) FROM certificates WHERE "deletedAt" IS NULL`},
	{"certificatePolicies", `SELECT COUNT(*) FROM pki_certificate_policies`},
	{"certificateProfiles", `SELECT COUNT(*) FROM pki_certificate_profiles`},
	{"pkiApplications", `SELECT COUNT(*) FROM pki_applications`},
	{"pkiSyncs", `SELECT COUNT(*) FROM pki_syncs`},
	{"pkiSigners", `SELECT COUNT(*) FROM pki_signers`},
	{"pkiDiscoveryConfigs", `SELECT COUNT(*) FROM pki_discovery_configs`},
	{"pkiAlerts", `SELECT COUNT(*) FROM pki_alerts_v2`},
	{"dynamicSecrets", `SELECT COUNT(*) FROM dynamic_secrets`},
	{"groups", `SELECT COUNT(*) FROM groups`},
	{"secretApprovalPolicies", `SELECT COUNT(*) FROM approval_policies WHERE type = 'secret-change'`},
	{"accessApprovalPolicies", `SELECT COUNT(*) FROM approval_policies WHERE type = 'secret-access'`},
	{"samlConfigs", `SELECT COUNT(*) FROM saml_configs`},
	{"oidcConfigs", `SELECT COUNT(*) FROM oidc_configs`},
	{"ldapConfigs", `SELECT COUNT(*) FROM ldap_configs`},
	{"scimTokens", `SELECT COUNT(*) FROM scim_tokens`},
	{"auditLogStreams", `SELECT COUNT(*) FROM audit_log_streams`},
	{"secretRotations", `SELECT COUNT(*) FROM secret_rotations_v2`},
	{"webhooks", `SELECT COUNT(*) FROM webhooks`},
	{"customProjectRoles", `SELECT COUNT(*) FROM roles WHERE "projectId" IS NOT NULL AND slug NOT IN ` + builtInRoleSlugs},
	{"customOrgRoles", `SELECT COUNT(*) FROM roles WHERE "projectId" IS NULL AND slug NOT IN ` + builtInRoleSlugs},
	{"kmipClients", `SELECT COUNT(*) FROM kmip_clients`},
	{"pamResources", `SELECT COUNT(*) FROM pam_resources`},
	{"pamAccounts", `SELECT COUNT(*) FROM pam_accounts`},
	{"honeyTokens", `SELECT COUNT(*) FROM honey_tokens`},
	{"proxiedServices", `SELECT COUNT(*) FROM proxied_services`},
	{"proxiedServicesUsedLast7Days", `SELECT COUNT(*) FROM proxied_services WHERE "lastUsedAt" > NOW() - INTERVAL '7 days'`},
	{"agentVaultProxies", selfHostedProxies + `'proxy'`},
	{"activeAgentVaultProxies", selfHostedProxies + `'proxy'` + proxyIsActive},
	{"agentVaultMcpGateways", selfHostedProxies + `'mcp-gateway'`},
	{"activeAgentVaultMcpGateways", selfHostedProxies + `'mcp-gateway'` + proxyIsActive},
	{"enabledManagedAgentVaultMcpGateways", `SELECT COUNT(*) FROM agent_vault_proxies WHERE hosting = 'managed' AND enabled = true`},
	{"agentVaultAccessBundles", `SELECT COUNT(*) FROM agent_vault_access_bundles`},
	// A project's own services, not the ones a session brought with it.
	{"agentVaultServices", `SELECT COUNT(*) FROM agent_vault_services WHERE "sessionId" IS NULL`},
	{"activeGateways", `SELECT COUNT(*) FROM gateways_v2 g WHERE ` + gatewayReachable},
}

var instanceBreakdowns = []struct{ property, query string }{
	{"integrationBreakdown", `SELECT integration, COUNT(*) FROM integrations GROUP BY integration`},
	{"projectTypeBreakdown", `SELECT type, COUNT(*) FROM projects GROUP BY type`},
	{"secretSyncBreakdown", `SELECT destination, COUNT(*) FROM secret_syncs GROUP BY destination`},
	{"pkiSyncBreakdown", `SELECT destination, COUNT(*) FROM pki_syncs GROUP BY destination`},
	{"pamAccountTypeBreakdown", `SELECT t.type, COUNT(*) FROM pam_accounts a JOIN pam_account_templates t ON a."templateId" = t.id GROUP BY t.type`},
}

// Each method a machine identity can log in with has a table of its own; so has each way of enrolling for a certificate.
var (
	identityAuthTables = []struct{ method, table string }{
		{"universal-auth", "identity_universal_auths"}, {"token-auth", "identity_token_auths"},
		{"kubernetes-auth", "identity_kubernetes_auths"}, {"gcp-auth", "identity_gcp_auths"},
		{"aws-auth", "identity_aws_auths"}, {"azure-auth", "identity_azure_auths"},
		{"oci-auth", "identity_oci_auths"}, {"oidc-auth", "identity_oidc_auths"},
		{"jwt-auth", "identity_jwt_auths"}, {"ldap-auth", "identity_ldap_auths"},
		{"alicloud-auth", "identity_alicloud_auths"}, {"tls-cert-auth", "identity_tls_cert_auths"},
		{"spiffe-auth", "identity_spiffe_auths"},
	}
	pkiEnrollmentTables = []struct{ method, table string }{
		{"est", "pki_est_enrollment_configs"}, {"api", "pki_api_enrollment_configs"},
		{"acme", "pki_acme_enrollment_configs"}, {"scep", "pki_scep_enrollment_configs"},
	}
)

func (s *postgres) InstanceStats(ctx context.Context) (*models.InstanceStats, error) {
	db := s.conn.Reader(pgtx.Replica)
	stats := &models.InstanceStats{Counts: map[string]int{}, Breakdowns: map[string]map[string]int{}}

	for _, count := range instanceCounts {
		var value int
		if err := db.QueryRow(ctx, count.query).Scan(&value); err != nil {
			return nil, failed("count "+count.property, err)
		}
		stats.Counts[count.property] = value
	}
	for _, breakdown := range instanceBreakdowns {
		byType, err := countsByKey(ctx, db, breakdown.query)
		if err != nil {
			return nil, failed("count "+breakdown.property, err)
		}
		stats.Breakdowns[breakdown.property] = byType
	}

	perTable := []struct {
		total, breakdown string
		tables           []struct{ method, table string }
	}{
		{"identityAuthMethods", "identityAuthMethodBreakdown", identityAuthTables},
		{"pkiEnrollmentMethods", "pkiEnrollmentMethodBreakdown", pkiEnrollmentTables},
	}
	for _, group := range perTable {
		selects := make([]string, len(group.tables))
		for i, entry := range group.tables {
			selects[i] = `SELECT '` + entry.method + `', COUNT(*) FROM ` + entry.table
		}
		byMethod, err := countsByKey(ctx, db, strings.Join(selects, " UNION ALL "))
		if err != nil {
			return nil, failed("count "+group.total, err)
		}
		total := 0
		for method, count := range byMethod {
			total += count
			if count == 0 {
				delete(byMethod, method)
			}
		}
		stats.Counts[group.total] = total
		stats.Breakdowns[group.breakdown] = byMethod
	}

	rows, err := db.Query(ctx, `
		SELECT o.id::text, o.name,
			(SELECT COUNT(*) FROM memberships m
				WHERE m."scopeOrgId" = o.id AND m.scope = 'organization' AND m.status = 'accepted' AND m."actorUserId" IS NOT NULL),
			(SELECT COUNT(*) FROM projects p WHERE p."orgId" = o.id)
		FROM organizations o`)
	if err != nil {
		return nil, failed("list organizations", err)
	}
	stats.Organizations, err = pgx.CollectRows(rows, func(row pgx.CollectableRow) (models.OrgInstanceStats, error) {
		var org models.OrgInstanceStats
		err := row.Scan(&org.OrgID, &org.Name, &org.Users, &org.Projects)
		return org, err
	})
	if err != nil {
		return nil, failed("list organizations", err)
	}
	return stats, nil
}

func countsByKey(ctx context.Context, db pg.Querier, query string) (map[string]int, error) {
	rows, err := db.Query(ctx, query)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	counts := map[string]int{}
	for rows.Next() {
		var key string
		var count int
		if err := rows.Scan(&key, &count); err != nil {
			return nil, err
		}
		counts[key] = count
	}
	return counts, rows.Err()
}

func failed(action string, err error) error {
	return errutil.DatabaseErr("TelemetryInstanceStats").WithErrf("telemetry store: %s: %w", action, err)
}
