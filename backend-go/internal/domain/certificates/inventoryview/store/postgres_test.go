//go:build integration

package store_test

import (
	"testing"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/certificates/inventoryview/store"
	inventoryviewtest "github.com/infisical/api/internal/domain/certificates/inventoryview/testing"
	"github.com/infisical/api/internal/platform/pg/pgtest"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

func TestPostgresStore_Contract(t *testing.T) {
	db := pgtest.New(t)
	insert := func(t *testing.T, query string, args ...any) uuid.UUID {
		t.Helper()
		var id uuid.UUID
		if err := db.Primary().QueryRow(t.Context(), query, args...).Scan(&id); err != nil {
			t.Fatalf("fixture %q: %v", query, err)
		}
		return id
	}
	inventoryviewtest.RunStoreContract(t, store.NewPostgres(pgtx.PoolConn(db)), func(t *testing.T) inventoryviewtest.Fixture {
		t.Helper()
		slug := "p-" + uuid.NewString()[:8]
		projectID := insert(t, `INSERT INTO projects (name, slug, "orgId", type) VALUES ($1, $1, $2, 'cert-manager') RETURNING id`,
			slug, pgtest.NewOrg(t, db))
		return inventoryviewtest.Fixture{
			ProjectID:     projectID.String(),
			Alice:         insert(t, `INSERT INTO users (username) VALUES ($1) RETURNING id`, "alice-"+slug),
			Bob:           insert(t, `INSERT INTO users (username) VALUES ($1) RETURNING id`, "bob-"+slug),
			ApplicationID: insert(t, `INSERT INTO pki_applications ("projectId", name) VALUES ($1, $2) RETURNING id`, projectID.String(), slug),
		}
	})
}
