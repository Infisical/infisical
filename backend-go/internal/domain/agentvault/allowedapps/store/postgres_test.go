//go:build integration

package store_test

import (
	"context"
	"fmt"
	"testing"
	"time"

	"github.com/infisical/api/internal/domain/agentvault/allowedapps/store"
	allowedappstest "github.com/infisical/api/internal/domain/agentvault/allowedapps/testing"
	"github.com/infisical/api/internal/platform/pg"
	"github.com/infisical/api/internal/platform/pg/pgtest"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

type seeder struct {
	t  *testing.T
	db pg.DB
}

func (s seeder) scan(t allowedappstest.TB, query string, args ...any) string {
	t.Helper()
	var id string
	if err := s.db.Primary().QueryRow(context.Background(), query, args...).Scan(&id); err != nil {
		t.Fatalf("seed: %v", err)
	}
	return id
}

func (s seeder) Project(allowedappstest.TB) string { return pgtest.NewProject(s.t, s.db) }

func (s seeder) AppSession(t allowedappstest.TB, projectID, clientID string) string {
	email := fmt.Sprintf("u%d@example.com", time.Now().UnixNano())
	user := s.scan(t, `INSERT INTO users (email, username) VALUES ($1, $1) RETURNING id::text`, email)
	tokenSession := s.scan(t, `INSERT INTO auth_token_sessions (ip, "lastUsed", "userId") VALUES ('127.0.0.1', now(), $1) RETURNING id::text`, user)
	return s.scan(t, `INSERT INTO agent_vault_sessions ("projectId", "actorName", source, "serviceScope", "userId", "oauthTokenSessionId", "oauthClientId", "oauthClientName")
		VALUES ($1, 'app', 'app', 'all', $2, $3, $4, 'App') RETURNING id::text`, projectID, user, tokenSession, clientID)
}

func TestPostgresStore_Contract(t *testing.T) {
	db := pgtest.New(t)
	allowedappstest.RunStoreContract(t, store.NewPostgres(pgtx.PoolConn(db)), seeder{t: t, db: db})
}
