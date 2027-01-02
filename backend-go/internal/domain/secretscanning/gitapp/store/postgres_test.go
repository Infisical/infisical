//go:build integration

package store_test

import (
	"context"
	"testing"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	"github.com/infisical/api/internal/domain/secretscanning/gitapp/models"
	"github.com/infisical/api/internal/domain/secretscanning/gitapp/store"
	gitapptest "github.com/infisical/api/internal/domain/secretscanning/gitapp/testing"
	"github.com/infisical/api/internal/platform/pg"
	"github.com/infisical/api/internal/platform/pg/pgtest"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

type seeder struct{ db pg.DB }

func (s seeder) Risk(ctx context.Context, r models.Risk) (uuid.UUID, error) {
	var id uuid.UUID
	err := pgtx.PoolConn(s.db).Writer().QueryRow(ctx, `INSERT INTO secret_scanning_git_risks
		("orgId", "installationId", "repositoryFullName", "isResolved", tags, "createdAt")
		VALUES (@orgId, @installationId, @repo, COALESCE(@isResolved, false), @tags, @createdAt) RETURNING id`,
		pgx.NamedArgs{"orgId": r.OrgID, "installationId": r.InstallationID, "repo": r.RepositoryFullName, "isResolved": r.IsResolved,
			"tags": r.Tags, "createdAt": r.CreatedAt}).Scan(&id)
	return id, err
}

func (s seeder) Installation(ctx context.Context, orgID uuid.UUID) error {
	_, err := pgtx.PoolConn(s.db).Writer().Exec(ctx, `INSERT INTO git_app_org ("installationId", "userId", "orgId")
		VALUES (gen_random_uuid()::text, gen_random_uuid(), @orgId)`, pgx.NamedArgs{"orgId": orgID})
	return err
}

func TestPostgresStore_Contract(t *testing.T) {
	db := pgtest.New(t)
	gitapptest.RunStoreContract(t, store.NewPostgres(pgtx.PoolConn(db)), seeder{db},
		func(t *testing.T) uuid.UUID { return uuid.MustParse(pgtest.NewOrg(t, db)) })
}
