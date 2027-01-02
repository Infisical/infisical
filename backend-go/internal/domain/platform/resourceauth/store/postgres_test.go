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
	resourceauthtest.RunStoreContract(t, store.NewPostgresBindings(conn), store.NewPostgresEnrollmentTokens(conn), resourceauthtest.Fixtures{
		NewBinding: func(t *testing.T, method models.MethodType) (models.Binding, string) {
			t.Helper()
			orgID := pgtest.NewOrg(t, db)
			binding := models.Binding{Method: method, Resource: models.ResourceRef{Type: models.ResourceRelay}}
			err := db.Primary().QueryRow(t.Context(),
				`INSERT INTO relays (name, host, "orgId") VALUES ($1, 'relay.example.com', $2) RETURNING id::text`,
				"relay-"+uuid.NewString(), orgID).Scan(&binding.Resource.ID)
			if err != nil {
				t.Fatalf("insert relay: %v", err)
			}
			err = db.Primary().QueryRow(t.Context(),
				`INSERT INTO resource_auth_methods ("relayId", method) VALUES ($1, $2) RETURNING id::text`,
				binding.Resource.ID, method).Scan(&binding.ID)
			if err != nil {
				t.Fatalf("insert binding: %v", err)
			}
			return binding, orgID
		},
	})
}
