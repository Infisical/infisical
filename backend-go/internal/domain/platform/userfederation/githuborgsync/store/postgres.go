package store

import (
	"context"
	"errors"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"

	"github.com/infisical/api/internal/domain/platform/userfederation/githuborgsync/models"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

type postgres struct{ conn pgtx.Conn }

func NewPostgres(conn pgtx.Conn) Store { return &postgres{conn: conn} }

const columns = `id, "orgId", "githubOrgName", "isActive", "encryptedGithubOrgAccessToken", "createdAt", "updatedAt"`

type row struct {
	ID                            uuid.UUID `db:"id"`
	OrgID                         uuid.UUID `db:"orgId"`
	GithubOrgName                 string    `db:"githubOrgName"`
	IsActive                      *bool     `db:"isActive"`
	EncryptedGithubOrgAccessToken []byte    `db:"encryptedGithubOrgAccessToken"`
	CreatedAt                     time.Time `db:"createdAt"`
	UpdatedAt                     time.Time `db:"updatedAt"`
}

func dbErr(op string, err error) error {
	return errutil.DatabaseErr("Failed to query GitHub organization sync config").WithErrf("githuborgsync.%s: %w", op, err)
}

// one returns the single row of a query, or (nil, nil) when it has none.
func one(rows pgx.Rows, queryErr error, op string) (*models.Config, error) {
	if queryErr != nil {
		return nil, dbErr(op, queryErr)
	}
	found, err := pgx.CollectExactlyOneRow(rows, pgx.RowToStructByName[row])
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, nil
	}
	if err != nil {
		return nil, dbErr(op, err)
	}
	return models.Restore(models.Record(found)), nil
}

func (s *postgres) FindByOrgID(ctx context.Context, orgID uuid.UUID, from pgtx.ReadFrom) (*models.Config, error) {
	rows, err := s.conn.Reader(from).Query(ctx,
		`SELECT `+columns+` FROM github_org_sync_configs WHERE "orgId" = @orgId LIMIT 1`, pgx.NamedArgs{"orgId": orgID})
	return one(rows, err, "FindByOrgID")
}

// AlreadyConfigured is the refusal for an org that has a config.
func AlreadyConfigured(orgID uuid.UUID) error {
	return errutil.BadRequest("Organization %s already has GitHub Organization sync config.", orgID)
}

func (s *postgres) Insert(ctx context.Context, config *models.Config) (*models.Config, error) {
	rec := config.Record()
	rows, err := s.conn.Writer().Query(ctx, `
		INSERT INTO github_org_sync_configs (id, "orgId", "githubOrgName", "isActive", "encryptedGithubOrgAccessToken", "createdAt", "updatedAt")
		VALUES (@id, @orgId, @name, @isActive, @token, @createdAt, @updatedAt) RETURNING `+columns,
		pgx.NamedArgs{
			"id": rec.ID, "orgId": rec.OrgID, "name": rec.GithubOrgName, "isActive": rec.IsActive,
			"token": rec.EncryptedGithubOrgAccessToken, "createdAt": rec.CreatedAt, "updatedAt": rec.UpdatedAt,
		})
	saved, err := one(rows, err, "Insert")
	var pgErr *pgconn.PgError
	if errors.As(err, &pgErr) && pgErr.Code == "23505" {
		return nil, AlreadyConfigured(rec.OrgID)
	}
	return saved, err
}

func (s *postgres) SaveConfiguration(ctx context.Context, config *models.Config) (*models.Config, error) {
	rec := config.Record()
	rows, err := s.conn.Writer().Query(ctx, `
		UPDATE github_org_sync_configs
		SET "githubOrgName" = @name, "isActive" = @isActive, "encryptedGithubOrgAccessToken" = @token
		WHERE id = @id RETURNING `+columns,
		pgx.NamedArgs{"id": rec.ID, "name": rec.GithubOrgName, "isActive": rec.IsActive, "token": rec.EncryptedGithubOrgAccessToken})
	return one(rows, err, "SaveConfiguration")
}

func (s *postgres) Delete(ctx context.Context, id uuid.UUID) (*models.Config, error) {
	rows, err := s.conn.Writer().Query(ctx, `DELETE FROM github_org_sync_configs WHERE id = @id RETURNING `+columns, pgx.NamedArgs{"id": id})
	return one(rows, err, "Delete")
}
