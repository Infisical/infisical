//go:build integration

package store_test

import (
	"testing"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/platform/resourceauth/models"
	"github.com/infisical/api/internal/domain/platform/resourceauth/store"
	resourceauthtest "github.com/infisical/api/internal/domain/platform/resourceauth/testing"
	"github.com/infisical/api/internal/platform/pg/pgtest"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

func TestPostgresStore_Contract(t *testing.T) {
	db := pgtest.New(t)
	conn := pgtx.PoolConn(db)
	insert := func(t *testing.T, query string, args ...any) string {
		t.Helper()
		var id string
		if err := db.Primary().QueryRow(t.Context(), query, args...).Scan(&id); err != nil {
			t.Fatalf("%s: %v", query, err)
		}
		return id
	}
	stores := resourceauthtest.Stores{
		Bindings:         store.NewPostgresBindings(conn),
		EnrollmentTokens: store.NewPostgresEnrollmentTokens(conn),
		IdentityNames:    store.NewPostgresIdentityNames(conn),
	}
	resourceauthtest.RunStoreContract(t, stores, resourceauthtest.Fixtures{
		NewResource: func(t *testing.T) (models.ResourceRef, string) {
			orgID := pgtest.NewOrg(t, db)
			relayID := insert(t, `INSERT INTO relays (name, host, "orgId") VALUES ($1, 'relay.example.com', $2) RETURNING id::text`,
				"relay-"+uuid.NewString(), orgID)
			return models.ResourceRef{Type: models.ResourceRelay, ID: relayID}, orgID
		},
		NewGateway: func(t *testing.T) string {
			return insert(t, `INSERT INTO gateways_v2 (name, "orgId") VALUES ($1, $2) RETURNING id::text`,
				"gateway-"+uuid.NewString(), pgtest.NewOrg(t, db))
		},
		NewGatewayPool: func(t *testing.T) string {
			return insert(t, `INSERT INTO gateway_pools (name, "orgId") VALUES ($1, $2) RETURNING id::text`,
				"pool-"+uuid.NewString()[:8], pgtest.NewOrg(t, db))
		},
		NewIdentity: func(t *testing.T, name string) string {
			return insert(t, `INSERT INTO identities (name, "orgId") VALUES ($1, $2) RETURNING id::text`, name, pgtest.NewOrg(t, db))
		},
	})
}
