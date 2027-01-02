//go:build integration

package store_test

import (
	"testing"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	"github.com/infisical/api/internal/domain/certificates/legacypkialert/store"
	legacypkialerttest "github.com/infisical/api/internal/domain/certificates/legacypkialert/testing"
	"github.com/infisical/api/internal/platform/pg"
	"github.com/infisical/api/internal/platform/pg/pgtest"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

type seeder struct{ db pg.DB }

func (s seeder) NewCollection(t *testing.T) (string, uuid.UUID) {
	t.Helper()
	project := pgtest.NewProject(t, s.db)
	id := uuid.New()
	if _, err := s.db.Primary().Exec(t.Context(),
		`INSERT INTO pki_collections (id, "projectId", name, description) VALUES (@id, @projectId, 'collection', '')`,
		pgx.NamedArgs{"id": id, "projectId": project}); err != nil {
		t.Fatal(err)
	}
	return project, id
}

func TestPostgresStore_Contract(t *testing.T) {
	db := pgtest.New(t)
	legacypkialerttest.RunStoreContract(t, store.NewPostgres(pgtx.PoolConn(db)), seeder{db})
}
