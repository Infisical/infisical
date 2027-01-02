//go:build integration

package store_test

import (
	"testing"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/platform/gateway/store"
	gatewaytest "github.com/infisical/api/internal/domain/platform/gateway/testing"
	"github.com/infisical/api/internal/platform/pg"
	"github.com/infisical/api/internal/platform/pg/pgtest"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

func postgresFixtures(db pg.DB) gatewaytest.Fixtures {
	return gatewaytest.Fixtures{
		NewOrg: func(t *testing.T) string { return pgtest.NewOrg(t, db) },
		NewSubOrg: func(t *testing.T, rootOrgID string) string {
			t.Helper()
			var id string
			slug := "sub-" + uuid.NewString()
			if err := db.Primary().QueryRow(t.Context(),
				`INSERT INTO organizations (name, slug, "rootOrgId", "parentOrgId") VALUES ($1, $1, $2, $2) RETURNING id::text`,
				slug, rootOrgID).Scan(&id); err != nil {
				t.Fatalf("insert sub-org: %v", err)
			}
			return id
		},
		NewIdentity: func(t *testing.T, orgID string) (string, string) {
			t.Helper()
			var id string
			name := "identity-" + uuid.NewString()
			if err := db.Primary().QueryRow(t.Context(),
				`INSERT INTO identities (name, "orgId") VALUES ($1, $2) RETURNING id::text`, name, orgID).Scan(&id); err != nil {
				t.Fatalf("insert identity: %v", err)
			}
			return id, name
		},
	}
}

func TestPostgresGateways_Contract(t *testing.T) {
	db := pgtest.New(t)
	gatewaytest.RunGatewayStoreContract(t, store.NewPostgresGateways(pgtx.PoolConn(db)), postgresFixtures(db))
}

func TestPostgresRelays_Contract(t *testing.T) {
	db := pgtest.New(t)
	gatewaytest.RunRelayStoreContract(t, store.NewPostgresRelays(pgtx.PoolConn(db)), postgresFixtures(db))
}

func TestPostgresPools_Contract(t *testing.T) {
	db := pgtest.New(t)
	conn := pgtx.PoolConn(db)
	gatewaytest.RunPoolStoreContract(t, store.NewPostgresPools(conn), store.NewPostgresGateways(conn), postgresFixtures(db))
}
