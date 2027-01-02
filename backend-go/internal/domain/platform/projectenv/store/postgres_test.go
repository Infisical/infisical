//go:build integration

package store_test

import (
	"testing"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/platform/projectenv/store"
	projectenvtest "github.com/infisical/api/internal/domain/platform/projectenv/testing"
	"github.com/infisical/api/internal/platform/pg/pgtest"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

func TestPostgresStore_Contract(t *testing.T) {
	db := pgtest.New(t)
	projectenvtest.RunStoreContract(t, store.NewPostgres(pgtx.PoolConn(db)), projectenvtest.Fixtures{
		NewProject: func(t *testing.T) string { return pgtest.NewProject(t, db) },
		NewUser: func(t *testing.T) uuid.UUID {
			userID := uuid.New()
			if _, err := db.Primary().Exec(t.Context(),
				`INSERT INTO users (id, username) VALUES ($1, $2)`, userID, "user-"+userID.String()); err != nil {
				t.Fatalf("NewUser: %v", err)
			}
			return userID
		},
	})
}
