//go:build integration

package store_test

import (
	"testing"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/agentvault/session/store"
	sessiontest "github.com/infisical/api/internal/domain/agentvault/session/testing"
	"github.com/infisical/api/internal/platform/pg/pgtest"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

func TestPostgresStore_Contract(t *testing.T) {
	db := pgtest.New(t)
	sessiontest.RunStoreContract(t, store.NewPostgres(pgtx.PoolConn(db)), sessiontest.Fixtures{
		NewProject: func(t *testing.T) string { return pgtest.NewProject(t, db) },
		NewIdentity: func(t *testing.T, projectID, name string) uuid.UUID {
			var id uuid.UUID
			if err := db.Primary().QueryRow(t.Context(), `INSERT INTO identities (name, "orgId")
				SELECT $1, "orgId" FROM projects WHERE id = $2 RETURNING id`, name, projectID).Scan(&id); err != nil {
				t.Fatalf("insert identity: %v", err)
			}
			return id
		},
		AddSession: func(t *testing.T, seed sessiontest.Seed) {
			r := seed.Record
			if _, err := db.Primary().Exec(t.Context(), `INSERT INTO agent_vault_sessions
				(id, "projectId", "userId", "identityId", "actorType", "actorName", "actorEmail", label, source, "tokenHash", "createdAt")
				VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)`,
				r.ID, r.ProjectID, r.UserID, r.IdentityID, r.ActorType, r.ActorName, r.ActorEmail, r.Label, string(r.Source),
				seed.TokenHash, r.CreatedAt); err != nil {
				t.Fatalf("insert session: %v", err)
			}
			for _, e := range seed.Metadata {
				if _, err := db.Primary().Exec(t.Context(), `INSERT INTO resource_metadata (key, value, "orgId", "agentVaultSessionId", "createdAt")
					SELECT $1, $2, "orgId", $3, clock_timestamp() FROM projects WHERE id = $4`, e.Key, e.Value, r.ID, r.ProjectID); err != nil {
					t.Fatalf("insert metadata: %v", err)
				}
			}
		},
	})
}
