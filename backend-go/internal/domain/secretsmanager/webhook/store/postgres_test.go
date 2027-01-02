//go:build integration

package store_test

import (
	"testing"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/secretsmanager/webhook/models"
	"github.com/infisical/api/internal/domain/secretsmanager/webhook/store"
	webhooktest "github.com/infisical/api/internal/domain/secretsmanager/webhook/testing"
	"github.com/infisical/api/internal/platform/pg/pgtest"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

func TestPostgresStore_Contract(t *testing.T) {
	db := pgtest.New(t)
	webhooktest.RunStoreContract(t, store.NewPostgres(pgtx.PoolConn(db)), func(t *testing.T, slug string) (string, models.Environment) {
		project := pgtest.NewProject(t, db)
		env := models.Environment{ID: uuid.New(), Slug: slug, Name: slug + " name"}
		_, err := db.Primary().Exec(t.Context(),
			`INSERT INTO project_environments (id, name, slug, position, "projectId") VALUES ($1, $2, $3, 1, $4)`,
			env.ID, env.Name, env.Slug, project)
		if err != nil {
			t.Fatal(err)
		}
		return project, env
	})
}
