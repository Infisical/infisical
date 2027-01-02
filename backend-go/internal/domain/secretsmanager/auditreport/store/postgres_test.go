//go:build integration

package store_test

import (
	"testing"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/secretsmanager/auditreport/store"
	auditreporttest "github.com/infisical/api/internal/domain/secretsmanager/auditreport/testing"
	"github.com/infisical/api/internal/platform/pg/pgtest"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

func TestPostgresStore_Contract(t *testing.T) {
	db := pgtest.New(t)
	auditreporttest.RunStoreContract(t, store.NewPostgres(pgtx.PoolConn(db)), func(t *testing.T) auditreporttest.Scope {
		sc := auditreporttest.Scope{ProjectID: pgtest.NewProject(t, db)}
		if err := db.Primary().QueryRow(t.Context(), `SELECT "orgId"::text FROM projects WHERE id = $1`, sc.ProjectID).Scan(&sc.OrgID); err != nil {
			t.Fatal(err)
		}
		if err := db.Primary().QueryRow(t.Context(), `INSERT INTO users (username) VALUES ($1) RETURNING id::text`,
			"user-"+uuid.NewString()).Scan(&sc.UserID); err != nil {
			t.Fatal(err)
		}
		return sc
	})
}
