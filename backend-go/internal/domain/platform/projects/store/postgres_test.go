//go:build integration

package store_test

import (
	"testing"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/platform/projects/store"
	projectstest "github.com/infisical/api/internal/domain/platform/projects/testing"
	"github.com/infisical/api/internal/platform/pg/pgtest"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

func TestPostgresStore_Contract(t *testing.T) {
	db := pgtest.New(t)
	projectstest.RunStoreContract(t, store.NewPostgres(pgtx.PoolConn(db)), projectstest.Fixtures{
		NewOrg: func(t *testing.T) uuid.UUID { return uuid.MustParse(pgtest.NewOrg(t, db)) },
		NewSubOrg: func(t *testing.T, rootOrgID uuid.UUID) uuid.UUID {
			orgID := uuid.MustParse(pgtest.NewOrg(t, db))
			if _, err := db.Primary().Exec(t.Context(),
				`UPDATE organizations SET "rootOrgId" = $1, "parentOrgId" = $1 WHERE id = $2`, rootOrgID, orgID); err != nil {
				t.Fatalf("NewSubOrg: %v", err)
			}
			return orgID
		},
		NewUserMember: func(t *testing.T, orgID uuid.UUID, projectID string) uuid.UUID {
			userID := uuid.New()
			if _, err := db.Primary().Exec(t.Context(),
				`INSERT INTO users (id, username) VALUES ($1, $2)`, userID, "user-"+userID.String()); err != nil {
				t.Fatalf("NewUserMember user: %v", err)
			}
			if _, err := db.Primary().Exec(t.Context(),
				`INSERT INTO memberships (scope, "actorUserId", "scopeOrgId", "scopeProjectId") VALUES ('project', $1, $2, $3)`,
				userID, orgID, projectID); err != nil {
				t.Fatalf("NewUserMember membership: %v", err)
			}
			return userID
		},
	})
}
