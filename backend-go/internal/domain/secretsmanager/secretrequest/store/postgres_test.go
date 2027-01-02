//go:build integration

package store_test

import (
	"testing"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/secretsmanager/secretrequest/store"
	secretrequesttest "github.com/infisical/api/internal/domain/secretsmanager/secretrequest/testing"
	"github.com/infisical/api/internal/platform/pg/pgtest"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

func TestPostgresStore_Contract(t *testing.T) {
	db := pgtest.New(t)
	insert := func(t *testing.T, query, value string) uuid.UUID {
		t.Helper()
		var id uuid.UUID
		if err := db.Primary().QueryRow(t.Context(), query, value).Scan(&id); err != nil {
			t.Fatal(err)
		}
		return id
	}
	secretrequesttest.RunStoreContract(t, store.NewPostgres(pgtx.PoolConn(db)), secretrequesttest.Fixtures{
		NewOrg: func(t *testing.T, name string) uuid.UUID {
			return insert(t, `INSERT INTO organizations (name, slug) VALUES ($1, $1) RETURNING id`, name)
		},
		NewUser: func(t *testing.T, username string) uuid.UUID {
			return insert(t, `INSERT INTO users (username) VALUES ($1) RETURNING id`, username)
		},
	})
}
