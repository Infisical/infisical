package server

import (
	"context"
	"errors"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"

	gatewaymodels "github.com/infisical/api/internal/domain/platform/gateway/models"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/pg"
)

// gatewayUsage lists what is bound to a gateway or pool by reading each consumer's tables, the
// way the TS usage providers do (gateway-usage-providers.ts and the providers Machine Identities
// and Infrastructure Management register).
// TODO(port): app-connections, dynamic-secrets, pki-discovery, machine-identities, iac. Replace
// each query with the owning domain's service once it is ported.
type gatewayUsage struct{ db pg.DB }

// The consumer tables that can point at a pool. A kind missing here reads as unused, so a new
// pool consumer must be added to both lists.
var poolUsageCountTables = []string{"identity_kubernetes_auths", "pki_discovery_configs", "app_connections", "dynamic_secrets"}

func usageErr(what string, err error) error {
	return errutil.DatabaseErr("Failed to load connected resources").WithErrf("gatewayUsage.%s: %w", what, err)
}

func collectUsage[T any](ctx context.Context, db *pgxpool.Pool, what, query, id string) ([]T, error) {
	rows, err := db.Query(ctx, query, pgx.NamedArgs{"id": id})
	if err != nil {
		return nil, usageErr(what, err)
	}
	items, err := pgx.CollectRows(rows, pgx.RowToStructByPos[T])
	if err != nil {
		return nil, usageErr(what, err)
	}
	return items, nil
}

func (u gatewayUsage) ListForPool(ctx context.Context, poolID string) (*gatewaymodels.PoolConnectedResources, error) {
	replica := u.db.Replica()
	var res gatewaymodels.PoolConnectedResources
	var err error
	if res.KubernetesAuths, err = collectUsage[gatewaymodels.ConnectedKubernetesAuth](ctx, replica, "kubernetesAuths", `
		SELECT k.id::text, k."identityId"::text, i.name
		FROM identity_kubernetes_auths k LEFT JOIN identities i ON i.id = k."identityId"
		WHERE k."gatewayPoolId" = @id::uuid`, poolID); err != nil {
		return nil, err
	}
	if res.PkiDiscoveryConfigs, err = collectUsage[gatewaymodels.ConnectedPkiDiscoveryConfig](ctx, replica, "pkiDiscoveryConfigs", `
		SELECT c.id::text, c.name, c."projectId", p.name
		FROM pki_discovery_configs c LEFT JOIN projects p ON p.id = c."projectId"
		WHERE c."gatewayPoolId" = @id::uuid`, poolID); err != nil {
		return nil, err
	}
	if res.AppConnections, err = collectUsage[gatewaymodels.ConnectedAppConnection](ctx, replica, "appConnections", `
		SELECT a.id::text, a.name, a.app, a."projectId", p.name
		FROM app_connections a LEFT JOIN projects p ON p.id = a."projectId"
		WHERE a."gatewayPoolId" = @id::uuid`, poolID); err != nil {
		return nil, err
	}
	if res.DynamicSecrets, err = collectUsage[gatewaymodels.ConnectedDynamicSecret](ctx, replica, "dynamicSecrets", `
		SELECT d.id::text, d.name, d.type, d."folderId"::text, e."projectId", p.name, e.slug
		FROM dynamic_secrets d
			JOIN secret_folders f ON f.id = d."folderId"
			JOIN project_environments e ON e.id = f."envId"
			JOIN projects p ON p.id = e."projectId"
		WHERE e."deleteAfter" IS NULL AND d."gatewayPoolId" = @id::uuid`, poolID); err != nil {
		return nil, err
	}
	if res.IacProjects, err = u.ListIacProjectsForPool(ctx, poolID); err != nil {
		return nil, err
	}
	return &res, nil
}

// ListIacProjectsForPool reads the primary: a delete guard that missed an executor saved a moment
// ago would let the foreign key clear it. A project waiting to be deleted is left out.
func (u gatewayUsage) ListIacProjectsForPool(ctx context.Context, poolID string) ([]gatewaymodels.ConnectedIacProject, error) {
	return collectUsage[gatewaymodels.ConnectedIacProject](ctx, u.db.Primary(), "iacProjects", `
		SELECT p.id, p.name
		FROM iac_project_settings s JOIN projects p ON p.id = s."projectId" AND p."orgId" = s."orgId"
		WHERE p."deleteAfter" IS NULL AND s."gatewayPoolId" = @id::uuid
		ORDER BY lower(p.name), p.id`, poolID)
}

func (u gatewayUsage) CountForPools(ctx context.Context, poolIDs []string) (map[string]int, error) {
	counts := make(map[string]int, len(poolIDs))
	if len(poolIDs) == 0 {
		return counts, nil
	}
	query := `
		SELECT s."gatewayPoolId"::text, count(*)::int
		FROM iac_project_settings s JOIN projects p ON p.id = s."projectId" AND p."orgId" = s."orgId"
		WHERE p."deleteAfter" IS NULL AND s."gatewayPoolId" = ANY(@ids::uuid[])
		GROUP BY s."gatewayPoolId"`
	for _, table := range poolUsageCountTables {
		query += `
		UNION ALL
		SELECT "gatewayPoolId"::text, count(*)::int FROM ` + table + `
		WHERE "gatewayPoolId" = ANY(@ids::uuid[]) GROUP BY "gatewayPoolId"`
	}
	rows, err := u.db.Replica().Query(ctx, query, pgx.NamedArgs{"ids": poolIDs})
	if err != nil {
		return nil, usageErr("CountForPools", err)
	}
	var poolID string
	var count int
	if _, err := pgx.ForEachRow(rows, []any{&poolID, &count}, func() error {
		counts[poolID] += count
		return nil
	}); err != nil {
		return nil, usageErr("CountForPools", err)
	}
	return counts, nil
}

// The gateway column of each consumer table, and for PAM accounts the template they inherit it from.
const (
	pamAccountGatewaySQL = `coalesce(a."gatewayId", t."gatewayId")`
	liveIacProjectsSQL   = `iac_project_settings s JOIN projects p ON p.id = s."projectId" AND p."orgId" = s."orgId"
		WHERE p."deleteAfter" IS NULL`
)

func (u gatewayUsage) ListForGateway(ctx context.Context, gatewayID string) (*gatewaymodels.ConnectedResources, error) {
	replica := u.db.Replica()
	var res gatewaymodels.ConnectedResources
	var err error
	if res.AppConnections, err = u.listAppConnectionsForGateway(ctx, replica, gatewayID); err != nil {
		return nil, err
	}
	if res.DynamicSecrets, err = collectUsage[gatewaymodels.ConnectedDynamicSecret](ctx, replica, "dynamicSecrets", `
		SELECT d.id::text, d.name, d.type, d."folderId"::text, e."projectId", p.name, e.slug
		FROM dynamic_secrets d
			JOIN secret_folders f ON f.id = d."folderId"
			JOIN project_environments e ON e.id = f."envId"
			JOIN projects p ON p.id = e."projectId"
		WHERE e."deleteAfter" IS NULL AND d."gatewayV2Id" = @id::uuid`, gatewayID); err != nil {
		return nil, err
	}
	if res.KubernetesAuths, err = collectUsage[gatewaymodels.ConnectedKubernetesAuth](ctx, replica, "kubernetesAuths", `
		SELECT k.id::text, k."identityId"::text, i.name
		FROM identity_kubernetes_auths k LEFT JOIN identities i ON i.id = k."identityId"
		WHERE k."gatewayV2Id" = @id::uuid`, gatewayID); err != nil {
		return nil, err
	}
	if res.PkiDiscoveryConfigs, err = collectUsage[gatewaymodels.ConnectedPkiDiscoveryConfig](ctx, replica, "pkiDiscoveryConfigs", `
		SELECT c.id::text, c.name, c."projectId", p.name
		FROM pki_discovery_configs c LEFT JOIN projects p ON p.id = c."projectId"
		WHERE c."gatewayId" = @id::uuid`, gatewayID); err != nil {
		return nil, err
	}
	if res.PamAccounts, err = collectUsage[gatewaymodels.ConnectedPamAccount](ctx, replica, "pamAccounts", `
		SELECT a.id::text, a.name, t.type, f.name
		FROM pam_accounts a
			JOIN pam_account_templates t ON t.id = a."templateId"
			LEFT JOIN pam_folders f ON f.id = a."folderId"
		WHERE `+pamAccountGatewaySQL+` = @id::uuid`, gatewayID); err != nil {
		return nil, err
	}
	if res.PamAccountTemplates, err = collectUsage[gatewaymodels.ConnectedPamAccountTemplate](ctx, replica, "pamAccountTemplates", `
		SELECT id::text, name, type FROM pam_account_templates WHERE "gatewayId" = @id::uuid`, gatewayID); err != nil {
		return nil, err
	}
	if res.IacProjects, err = u.ListIacProjectsForGateway(ctx, gatewayID); err != nil {
		return nil, err
	}
	return &res, nil
}

func (u gatewayUsage) listAppConnectionsForGateway(ctx context.Context, db *pgxpool.Pool, gatewayID string) ([]gatewaymodels.ConnectedAppConnection, error) {
	return collectUsage[gatewaymodels.ConnectedAppConnection](ctx, db, "appConnections", `
		SELECT a.id::text, a.name, a.app, a."projectId", p.name
		FROM app_connections a LEFT JOIN projects p ON p.id = a."projectId"
		WHERE a."gatewayId" = @id::uuid`, gatewayID)
}

// ListAppConnectionsForGateway reads the primary: it guards the gateway delete, and no foreign
// key would stop a connection saved a moment ago from being left pointing at nothing.
func (u gatewayUsage) ListAppConnectionsForGateway(ctx context.Context, gatewayID string) ([]gatewaymodels.ConnectedAppConnection, error) {
	return u.listAppConnectionsForGateway(ctx, u.db.Primary(), gatewayID)
}

// ListIacProjectsForGateway reads the primary for the same reason as ListIacProjectsForPool.
func (u gatewayUsage) ListIacProjectsForGateway(ctx context.Context, gatewayID string) ([]gatewaymodels.ConnectedIacProject, error) {
	return collectUsage[gatewaymodels.ConnectedIacProject](ctx, u.db.Primary(), "iacProjects", `
		SELECT p.id, p.name
		FROM `+liveIacProjectsSQL+` AND s."gatewayId" = @id::uuid
		ORDER BY lower(p.name), p.id`, gatewayID)
}

func (u gatewayUsage) CountForGateways(ctx context.Context, gatewayIDs []string) (map[string]int, error) {
	counts := make(map[string]int, len(gatewayIDs))
	if len(gatewayIDs) == 0 {
		return counts, nil
	}
	query := `
		SELECT s."gatewayId"::text, count(*)::int FROM ` + liveIacProjectsSQL + ` AND s."gatewayId" = ANY(@ids::uuid[])
		GROUP BY s."gatewayId"
		UNION ALL
		SELECT ` + pamAccountGatewaySQL + `::text, count(*)::int
		FROM pam_accounts a JOIN pam_account_templates t ON t.id = a."templateId"
		WHERE ` + pamAccountGatewaySQL + ` = ANY(@ids::uuid[]) GROUP BY 1`
	for _, consumer := range []struct{ table, column string }{
		{"app_connections", "gatewayId"}, {"dynamic_secrets", "gatewayV2Id"}, {"identity_kubernetes_auths", "gatewayV2Id"},
		{"pki_discovery_configs", "gatewayId"}, {"pam_account_templates", "gatewayId"},
	} {
		query += `
		UNION ALL
		SELECT "` + consumer.column + `"::text, count(*)::int FROM ` + consumer.table + `
		WHERE "` + consumer.column + `" = ANY(@ids::uuid[]) GROUP BY 1`
	}
	rows, err := u.db.Replica().Query(ctx, query, pgx.NamedArgs{"ids": gatewayIDs})
	if err != nil {
		return nil, usageErr("CountForGateways", err)
	}
	var gatewayID string
	var count int
	if _, err := pgx.ForEachRow(rows, []any{&gatewayID, &count}, func() error {
		counts[gatewayID] += count
		return nil
	}); err != nil {
		return nil, usageErr("CountForGateways", err)
	}
	return counts, nil
}

// gatewayOrgSettings reads the org's pool requirement.
// TODO(port): organizations — read it through the organizations service once it exposes settings.
type gatewayOrgSettings struct{ db pg.DB }

func (s gatewayOrgSettings) RequireGatewayPools(ctx context.Context, orgID string) (bool, error) {
	var required bool
	err := s.db.Replica().QueryRow(ctx, `SELECT "requireGatewayPools" FROM organizations WHERE id = @id`, pgx.NamedArgs{"id": orgID}).Scan(&required)
	if errors.Is(err, pgx.ErrNoRows) {
		return false, nil
	}
	if err != nil {
		return false, errutil.DatabaseErr("Failed to load organization settings").WithErrf("gatewayOrgSettings.RequireGatewayPools(org=%s): %w", orgID, err)
	}
	return required, nil
}
