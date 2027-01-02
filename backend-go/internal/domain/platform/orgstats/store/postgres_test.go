//go:build integration

package store_test

import (
	"fmt"
	"testing"
	"time"

	"github.com/infisical/api/internal/domain/platform/orgstats/store"
	orgstatstest "github.com/infisical/api/internal/domain/platform/orgstats/testing"
	"github.com/infisical/api/internal/platform/pg/pgtest"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

func TestPostgresStore_Contract(t *testing.T) {
	db := pgtest.New(t)
	orgstatstest.RunStoreContract(t, store.NewPostgres(pgtx.PoolConn(db)),
		func(t *testing.T) string { return pgtest.NewOrg(t, db) },
		func(t *testing.T, project orgstatstest.FakeProject) {
			t.Helper()
			slug := fmt.Sprintf("stats-%d", time.Now().UnixNano())
			var deleteAfter *time.Time
			if project.PendingDeletion {
				at := time.Now().Add(time.Hour)
				deleteAfter = &at
			}
			var projectID string
			err := db.Primary().QueryRow(t.Context(),
				`INSERT INTO projects (name, slug, "orgId", type, "deleteAfter") VALUES ($1, $1, $2, $3, $4) RETURNING id`,
				slug, project.OrgID, string(project.Type), deleteAfter).Scan(&projectID)
			if err != nil {
				t.Fatalf("insert project: %v", err)
			}
			for i := range project.Environments {
				_, err := db.Primary().Exec(t.Context(),
					`INSERT INTO project_environments (name, slug, position, "projectId") VALUES ($1, $1, $2, $3)`,
					fmt.Sprintf("env-%d", i), i+1, projectID)
				if err != nil {
					t.Fatalf("insert environment: %v", err)
				}
			}
		})
}
