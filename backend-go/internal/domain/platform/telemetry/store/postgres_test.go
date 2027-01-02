//go:build integration

package store_test

import (
	"fmt"
	"testing"
	"time"

	"github.com/infisical/api/internal/domain/platform/telemetry/store"
	telemetrytest "github.com/infisical/api/internal/domain/platform/telemetry/testing"
	"github.com/infisical/api/internal/platform/pg/pgtest"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

func TestPostgresStore_Contract(t *testing.T) {
	db := pgtest.New(t)
	exec := func(t *testing.T, query string, args ...any) {
		t.Helper()
		if _, err := db.Primary().Exec(t.Context(), query, args...); err != nil {
			t.Fatalf("%s: %v", query, err)
		}
	}

	telemetrytest.RunStoreContract(t, store.NewPostgres(pgtx.PoolConn(db)), func(t *testing.T, fixture telemetrytest.Fixture) string {
		t.Helper()
		unique := fmt.Sprintf("%d", time.Now().UnixNano())
		var orgID string
		err := db.Primary().QueryRow(t.Context(),
			`INSERT INTO organizations (name, slug) VALUES ($1, $2) RETURNING id::text`, fixture.OrgName, "stats-"+unique).Scan(&orgID)
		if err != nil {
			t.Fatalf("insert org: %v", err)
		}
		for i := range fixture.Users + fixture.GhostUsers {
			isGhost := i >= fixture.Users
			var userID string
			err := db.Primary().QueryRow(t.Context(),
				`INSERT INTO users (username, "isGhost") VALUES ($1, $2) RETURNING id::text`,
				fmt.Sprintf("stats-%s-%d", unique, i), isGhost).Scan(&userID)
			if err != nil {
				t.Fatalf("insert user: %v", err)
			}
			if !isGhost {
				exec(t, `INSERT INTO memberships (scope, "scopeOrgId", "actorUserId", status) VALUES ('organization', $1, $2, 'accepted')`, orgID, userID)
			}
		}
		for i, projectType := range fixture.ProjectTypes {
			exec(t, `INSERT INTO projects (name, slug, "orgId", type) VALUES ($1, $1, $2, $3)`,
				fmt.Sprintf("stats-%s-%d", unique, i), orgID, projectType)
		}
		for i := range fixture.CustomOrgRoles {
			exec(t, `INSERT INTO roles (name, slug, "orgId", permissions) VALUES ($1, $1, $2, '[]')`, fmt.Sprintf("stats-%s-%d", unique, i), orgID)
		}
		for range fixture.BuiltInOrgRoles {
			exec(t, `INSERT INTO roles (name, slug, "orgId", permissions) VALUES ('Viewer', 'viewer', $1, '[]')`, orgID)
		}
		return orgID
	})
}
