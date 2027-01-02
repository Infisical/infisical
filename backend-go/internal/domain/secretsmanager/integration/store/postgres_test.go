//go:build integration

package store_test

import (
	"context"
	"testing"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	"github.com/infisical/api/internal/domain/secretsmanager/integration/models"
	"github.com/infisical/api/internal/domain/secretsmanager/integration/store"
	integrationtest "github.com/infisical/api/internal/domain/secretsmanager/integration/testing"
	"github.com/infisical/api/internal/platform/pg"
	"github.com/infisical/api/internal/platform/pg/pgtest"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

func newEnvironment(t *testing.T, db pg.DB, projectID, slug string, position int) models.Environment {
	t.Helper()
	env := models.Environment{ID: uuid.NewString(), Slug: slug, Name: slug + " env"}
	_, err := db.Primary().Exec(context.Background(), `
		INSERT INTO project_environments (id, name, slug, position, "projectId") VALUES (@id, @name, @slug, @position, @projectId)`,
		pgx.NamedArgs{"id": env.ID, "name": env.Name, "slug": env.Slug, "position": position, "projectId": projectID})
	if err != nil {
		t.Fatalf("insert environment: %v", err)
	}
	return env
}

func TestPostgresStore_Contract(t *testing.T) {
	db := pgtest.New(t)
	integrationtest.RunStoreContract(t, store.NewPostgres(pgtx.PoolConn(db)), func(t *testing.T) integrationtest.Fixture {
		ctx := context.Background()
		projectID := pgtest.NewProject(t, db)
		dev := newEnvironment(t, db, projectID, "dev", 1)
		prod := newEnvironment(t, db, projectID, "prod", 2)
		authID, id := uuid.NewString(), uuid.NewString()
		_, err := db.Primary().Exec(ctx, `
			INSERT INTO integration_auths (id, integration, algorithm, "keyEncoding", "projectId")
			VALUES (@id, 'github', 'aes-256-gcm', 'utf8', @projectId)`, pgx.NamedArgs{"id": authID, "projectId": projectID})
		if err != nil {
			t.Fatalf("insert integration auth: %v", err)
		}
		_, err = db.Primary().Exec(ctx, `
			INSERT INTO integrations (id, "isActive", integration, "integrationAuthId", "envId", "secretPath", metadata)
			VALUES (@id, true, 'github', @authId, @envId, '/', '{"secretSuffix":"_S"}')`,
			pgx.NamedArgs{"id": id, "authId": authID, "envId": dev.ID})
		if err != nil {
			t.Fatalf("insert integration: %v", err)
		}
		return integrationtest.Fixture{
			Integration: &models.Integration{ID: id, ProjectID: projectID, Kind: "github", IntegrationAuthID: authID,
				Environment: dev, SecretPath: "/", IsActive: true},
			Other: prod,
		}
	})
}
