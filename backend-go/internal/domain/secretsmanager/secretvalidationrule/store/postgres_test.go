//go:build integration

package store_test

import (
	"testing"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/secretsmanager/secretvalidationrule/models"
	"github.com/infisical/api/internal/domain/secretsmanager/secretvalidationrule/store"
	secretvalidationruletest "github.com/infisical/api/internal/domain/secretsmanager/secretvalidationrule/testing"
	"github.com/infisical/api/internal/platform/pg/pgtest"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

func TestPostgresStore_Contract(t *testing.T) {
	db := pgtest.New(t)
	projectID := pgtest.NewProject(t, db)
	env := models.Environment{ID: uuid.New(), Name: "Development", Slug: "dev-" + uuid.NewString()[:6]}
	if _, err := db.Primary().Exec(t.Context(), `INSERT INTO project_environments (id, name, slug, "projectId", position)
		VALUES ($1, $2, $3, $4, 1)`, env.ID, env.Name, env.Slug, projectID); err != nil {
		t.Fatal(err)
	}
	secretvalidationruletest.RunStoreContract(t, store.NewPostgres(pgtx.PoolConn(db)),
		secretvalidationruletest.Fixtures{ProjectID: projectID, Env: env})
}
