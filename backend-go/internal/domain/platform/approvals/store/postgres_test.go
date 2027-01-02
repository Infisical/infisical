//go:build integration

package store_test

import (
	"testing"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/platform/approvals/store"
	approvalstest "github.com/infisical/api/internal/domain/platform/approvals/testing"
	"github.com/infisical/api/internal/platform/pg"
	"github.com/infisical/api/internal/platform/pg/pgtest"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

func newUser(t *testing.T, db pg.DB) string {
	t.Helper()
	var id string
	if err := db.Primary().QueryRow(t.Context(), `INSERT INTO users (username) VALUES ($1) RETURNING id::text`, "user-"+uuid.NewString()).Scan(&id); err != nil {
		t.Fatalf("insert user: %v", err)
	}
	return id
}

func TestPostgresStores_Contract(t *testing.T) {
	db := pgtest.New(t)
	conn := pgtx.PoolConn(db)
	stores := store.Stores{
		Policies: store.NewPolicyStore(conn), Requests: store.NewRequestStore(conn), Grants: store.NewGrantStore(conn),
		DelegatedPolicies: store.NewDelegatedPolicyStore(conn), DelegatedRequests: store.NewDelegatedRequestStore(conn),
		AutoApproval: store.NewAutoApprovalStore(conn),
	}
	approvalstest.RunStoreContract(t, &stores, func(t *testing.T) approvalstest.Fixture {
		projectID := pgtest.NewProject(t, db)
		var orgID string
		if err := db.Primary().QueryRow(t.Context(), `SELECT "orgId"::text FROM projects WHERE id = $1`, projectID).Scan(&orgID); err != nil {
			t.Fatalf("read project org: %v", err)
		}
		var connectionID string
		if err := db.Primary().QueryRow(t.Context(), `INSERT INTO app_connections (name, app, method, "encryptedCredentials", "orgId")
			VALUES ($1, 'servicenow', 'basic-auth', '\\x00', $2) RETURNING id::text`, "conn-"+uuid.NewString()[:8], orgID).Scan(&connectionID); err != nil {
			t.Fatalf("insert app connection: %v", err)
		}
		return approvalstest.Fixture{
			ProjectID: projectID, OrgID: orgID, ScopeID: uuid.NewString(), ConnectionID: connectionID,
			UserIDs: [3]string{newUser(t, db), newUser(t, db), newUser(t, db)},
		}
	})
}
