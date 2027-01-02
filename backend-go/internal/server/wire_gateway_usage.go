package server

import (
	"context"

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
