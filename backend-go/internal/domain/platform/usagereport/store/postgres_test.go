//go:build integration

package store_test

import (
	"fmt"
	"testing"
	"time"

	"github.com/infisical/api/internal/domain/platform/usagereport/store"
	usagereporttest "github.com/infisical/api/internal/domain/platform/usagereport/testing"
	"github.com/infisical/api/internal/platform/pg/pgtest"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

func TestPostgresStore_Contract(t *testing.T) {
	db := pgtest.New(t)
	s := store.NewPostgres(pgtx.PoolConn(db))
	usagereporttest.RunStoreContract(t, s, func(t *testing.T, user usagereporttest.FakeUser) {
		t.Helper()
		_, err := db.Primary().Exec(t.Context(),
			`INSERT INTO users (username, "authMethods", "superAdmin", "isGhost") VALUES ($1, $2, $3, $4)`,
			fmt.Sprintf("usage-%d", time.Now().UnixNano()), user.AuthMethods, user.SuperAdmin, user.Ghost)
		if err != nil {
			t.Fatalf("insert user: %v", err)
		}
	})
}

// The joins and table names are exercised even though nothing is seeded for them.
func TestPostgresStore_Usage_CountsEveryTable(t *testing.T) {
	db := pgtest.New(t)
	pgtest.NewProject(t, db)
	usage, err := store.NewPostgres(pgtx.PoolConn(db)).Usage(t.Context())
	if err != nil {
		t.Fatalf("Usage: %v", err)
	}
	if usage.TotalProjects < 1 || len(usage.ProjectsByType) == 0 {
		t.Fatalf("projects = %d, by type %v", usage.TotalProjects, usage.ProjectsByType)
	}
}
