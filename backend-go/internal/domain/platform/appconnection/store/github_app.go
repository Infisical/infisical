package store

import (
	"context"
	"errors"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"

	"github.com/infisical/api/internal/domain/platform/appconnection/models"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

type GitHubAppStore interface {
	FindByID(ctx context.Context, id, orgID uuid.UUID) (*models.GitHubApp, error)
	FindByName(ctx context.Context, scope models.Scope, name string) (*models.GitHubApp, error)
	ListByScope(ctx context.Context, scope models.Scope) ([]*models.GitHubApp, error)
	LockForUpdate(ctx context.Context, id, orgID uuid.UUID) (*models.GitHubApp, error)
	InsertIfNameFree(ctx context.Context, app *models.GitHubApp) (*models.GitHubApp, error)
	Delete(ctx context.Context, app *models.GitHubApp) error
}

type githubAppPostgres struct{ conn pgtx.Conn }

func NewGitHubAppPostgres(conn pgtx.Conn) GitHubAppStore { return &githubAppPostgres{conn} }

const gitHubAppColumns = `id, "orgId", "projectId", name, "appId", "clientId", "encryptedClientSecret", "encryptedPrivateKey", slug, owner, host, "instanceType", "createdAt", "updatedAt"`

func scanGitHubApp(row pgx.Row) (*models.GitHubApp, error) {
	var r models.GitHubAppRecord
	var projectID *string
	err := row.Scan(&r.ID, &r.Scope.OrgID, &projectID, &r.Name, &r.AppID, &r.ClientID, &r.EncryptedClientSecret, &r.EncryptedPrivateKey,
		&r.Slug, &r.Owner, &r.Host, &r.InstanceType, &r.CreatedAt, &r.UpdatedAt)
	if err != nil {
		return nil, err
	}
	if projectID != nil {
		r.Scope.ProjectID = *projectID
	}
	return models.RestoreGitHubApp(&r), nil
}

func oneGitHubApp(row pgx.Row, op string) (*models.GitHubApp, error) {
	app, err := scanGitHubApp(row)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, nil //nolint:nilnil // absent row or conflict
	}
	if err != nil {
		return nil, dbErr(op, err)
	}
	return app, nil
}

func (s *githubAppPostgres) FindByID(ctx context.Context, id, orgID uuid.UUID) (*models.GitHubApp, error) {
	return oneGitHubApp(s.conn.Reader(pgtx.Replica).QueryRow(ctx,
		`SELECT `+gitHubAppColumns+` FROM github_apps WHERE id=$1 AND "orgId"=$2`, id, orgID), "GitHubApp.FindByID")
}

func (s *githubAppPostgres) FindByName(ctx context.Context, scope models.Scope, name string) (*models.GitHubApp, error) {
	// Registration checks must see apps created by earlier callbacks.
	return oneGitHubApp(s.conn.Reader(pgtx.Primary).QueryRow(ctx,
		`SELECT `+gitHubAppColumns+` FROM github_apps WHERE "orgId"=$1 AND "projectId" IS NOT DISTINCT FROM NULLIF($2, '') AND name=$3`,
		scope.OrgID, scope.ProjectID, name), "GitHubApp.FindByName")
}

func (s *githubAppPostgres) ListByScope(ctx context.Context, scope models.Scope) ([]*models.GitHubApp, error) {
	rows, err := s.conn.Reader(pgtx.Replica).Query(ctx,
		`SELECT `+gitHubAppColumns+` FROM github_apps WHERE "orgId"=$1 AND "projectId" IS NOT DISTINCT FROM NULLIF($2, '')`, scope.OrgID, scope.ProjectID)
	if err != nil {
		return nil, dbErr("GitHubApp.ListByScope", err)
	}
	defer rows.Close()
	apps := make([]*models.GitHubApp, 0)
	for rows.Next() {
		app, err := scanGitHubApp(rows)
		if err != nil {
			return nil, dbErr("GitHubApp.ListByScope", err)
		}
		apps = append(apps, app)
	}
	if err := rows.Err(); err != nil {
		return nil, dbErr("GitHubApp.ListByScope", err)
	}
	return apps, nil
}

func (s *githubAppPostgres) LockForUpdate(ctx context.Context, id, orgID uuid.UUID) (*models.GitHubApp, error) {
	return oneGitHubApp(s.conn.Writer().QueryRow(ctx,
		`SELECT `+gitHubAppColumns+` FROM github_apps WHERE id=$1 AND "orgId"=$2 FOR UPDATE`, id, orgID), "GitHubApp.LockForUpdate")
}

func (s *githubAppPostgres) InsertIfNameFree(ctx context.Context, app *models.GitHubApp) (*models.GitHubApp, error) {
	r := app.Record()
	return oneGitHubApp(s.conn.Writer().QueryRow(ctx, `INSERT INTO github_apps
		(id, "orgId", "projectId", name, "appId", "clientId", "encryptedClientSecret", "encryptedPrivateKey", slug, owner, host, "instanceType")
		VALUES ($1,$2,NULLIF($3,''),$4,$5,$6,$7,$8,$9,$10,$11,$12) ON CONFLICT DO NOTHING RETURNING `+gitHubAppColumns,
		r.ID, r.Scope.OrgID, r.Scope.ProjectID, r.Name, r.AppID, r.ClientID, r.EncryptedClientSecret, r.EncryptedPrivateKey,
		r.Slug, r.Owner, r.Host, r.InstanceType), "GitHubApp.InsertIfNameFree")
}

func (s *githubAppPostgres) Delete(ctx context.Context, app *models.GitHubApp) error {
	_, err := s.conn.Writer().Exec(ctx, `DELETE FROM github_apps WHERE id=$1 AND "orgId"=$2`, app.ID(), app.Scope().OrgID)
	if err == nil {
		return nil
	}
	var pgErr *pgconn.PgError
	if errors.As(err, &pgErr) && pgErr.Code == foreignKeyViolation {
		return app.InUse()
	}
	return dbErr("GitHubApp.Delete", err)
}
