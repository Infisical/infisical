package store

import (
	"context"
	"errors"
	"time"

	"github.com/jackc/pgx/v5"

	"github.com/infisical/api/internal/domain/secretsmanager/integration/models"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

type postgres struct {
	conn pgtx.Conn
}

// NewPostgres returns the Store backed by the integrations table.
func NewPostgres(conn pgtx.Conn) Store { return &postgres{conn: conn} }

const columns = `i.id::text AS id, e."projectId", i.integration, i."integrationAuthId"::text AS "integrationAuthId",
	e.id::text AS "envId", e.slug AS "envSlug", e.name AS "envName", i."secretPath", i."isActive",
	i.url, i.app, i."appId", i."targetEnvironment", i."targetEnvironmentId", i."targetService",
	i."targetServiceId", i.owner, i.path, i.region, i.scope, i.metadata, i."createdAt", i."updatedAt",
	i."lastUsed", i."isSynced", i."syncMessage", i."lastSyncJobId"`

type row struct {
	ID                  string         `db:"id"`
	ProjectID           string         `db:"projectId"`
	Integration         string         `db:"integration"`
	IntegrationAuthID   string         `db:"integrationAuthId"`
	EnvID               string         `db:"envId"`
	EnvSlug             string         `db:"envSlug"`
	EnvName             string         `db:"envName"`
	SecretPath          string         `db:"secretPath"`
	IsActive            bool           `db:"isActive"`
	URL                 *string        `db:"url"`
	App                 *string        `db:"app"`
	AppID               *string        `db:"appId"`
	TargetEnvironment   *string        `db:"targetEnvironment"`
	TargetEnvironmentID *string        `db:"targetEnvironmentId"`
	TargetService       *string        `db:"targetService"`
	TargetServiceID     *string        `db:"targetServiceId"`
	Owner               *string        `db:"owner"`
	Path                *string        `db:"path"`
	Region              *string        `db:"region"`
	Scope               *string        `db:"scope"`
	Metadata            map[string]any `db:"metadata"`
	CreatedAt           time.Time      `db:"createdAt"`
	UpdatedAt           time.Time      `db:"updatedAt"`
	LastUsed            *time.Time     `db:"lastUsed"`
	IsSynced            *bool          `db:"isSynced"`
	SyncMessage         *string        `db:"syncMessage"`
	LastSyncJobID       *string        `db:"lastSyncJobId"`
}

func (r *row) model() *models.Integration {
	return &models.Integration{
		ID: r.ID, ProjectID: r.ProjectID, Kind: models.Kind(r.Integration), IntegrationAuthID: r.IntegrationAuthID,
		Environment: models.Environment{ID: r.EnvID, Slug: r.EnvSlug, Name: r.EnvName},
		SecretPath:  r.SecretPath, IsActive: r.IsActive, URL: r.URL, App: r.App, AppID: r.AppID,
		TargetEnvironment: r.TargetEnvironment, TargetEnvironmentID: r.TargetEnvironmentID,
		TargetService: r.TargetService, TargetServiceID: r.TargetServiceID, Owner: r.Owner, Path: r.Path,
		Region: r.Region, Scope: r.Scope, Metadata: r.Metadata, CreatedAt: r.CreatedAt, UpdatedAt: r.UpdatedAt,
		LastUsed: r.LastUsed, IsSynced: r.IsSynced, SyncMessage: r.SyncMessage, LastSyncJobID: r.LastSyncJobID,
	}
}

func one(rows pgx.Rows, queryErr error, op string) (*models.Integration, error) {
	if queryErr != nil {
		return nil, errutil.DatabaseErr("Failed to query integrations").WithErrf("%s: %w", op, queryErr)
	}
	r, err := pgx.CollectExactlyOneRow(rows, pgx.RowToStructByName[row])
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, nil //nolint:nilnil // absent row is not an error, see Store
	}
	if err != nil {
		return nil, errutil.DatabaseErr("Failed to query integrations").WithErrf("%s: %w", op, err)
	}
	return r.model(), nil
}

func (s *postgres) FindByID(ctx context.Context, id string) (*models.Integration, error) {
	rows, err := s.conn.Reader(pgtx.Replica).Query(ctx, `
		SELECT `+columns+` FROM integrations i
		JOIN project_environments e ON e.id = i."envId"
		WHERE i.id::text = @id`, pgx.NamedArgs{"id": id})
	return one(rows, err, "integration.store.FindByID")
}

func (s *postgres) SaveTarget(ctx context.Context, in *models.Integration) (*models.Integration, error) {
	rows, err := s.conn.Writer().Query(ctx, `
		WITH i AS (
			UPDATE integrations SET "envId" = @envId, "secretPath" = @secretPath, "isActive" = @isActive,
				app = @app, "appId" = @appId, "targetEnvironment" = @targetEnvironment, owner = @owner,
				region = @region, path = @path, metadata = @metadata, "updatedAt" = now()
			WHERE id::text = @id
			RETURNING *
		)
		SELECT `+columns+` FROM i JOIN project_environments e ON e.id = i."envId"`,
		pgx.NamedArgs{
			"id": in.ID, "envId": in.Environment.ID, "secretPath": in.SecretPath, "isActive": in.IsActive,
			"app": in.App, "appId": in.AppID, "targetEnvironment": in.TargetEnvironment, "owner": in.Owner,
			"region": in.Region, "path": in.Path, "metadata": in.Metadata,
		})
	return one(rows, err, "integration.store.SaveTarget")
}

func (s *postgres) Delete(ctx context.Context, id string) (*models.Integration, error) {
	rows, err := s.conn.Writer().Query(ctx, `
		WITH i AS (DELETE FROM integrations WHERE id::text = @id RETURNING *)
		SELECT `+columns+` FROM i JOIN project_environments e ON e.id = i."envId"`, pgx.NamedArgs{"id": id})
	return one(rows, err, "integration.store.Delete")
}
