package store

import (
	"context"
	"errors"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	"github.com/infisical/api/internal/domain/platform/appconnproviders/models"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

type postgres struct {
	conn pgtx.Conn
}

// NewPostgres returns the Store backed by the app_connections table.
func NewPostgres(conn pgtx.Conn) Store { return &postgres{conn: conn} }

type row struct {
	ID                   uuid.UUID  `db:"id"`
	Name                 string     `db:"name"`
	App                  string     `db:"app"`
	Method               string     `db:"method"`
	OrgID                uuid.UUID  `db:"orgId"`
	ProjectID            *string    `db:"projectId"`
	GatewayID            *uuid.UUID `db:"gatewayId"`
	GatewayPoolID        *uuid.UUID `db:"gatewayPoolId"`
	EncryptedCredentials []byte     `db:"encryptedCredentials"`
	Description          *string    `db:"description"`
	Version              int        `db:"version"`
	CreatedAt            time.Time  `db:"createdAt"`
	UpdatedAt            time.Time  `db:"updatedAt"`
	PlatformManaged      *bool      `db:"isPlatformManagedCredentials"`
	AutoRotation         bool       `db:"isAutoRotationEnabled"`
}

const connectionColumns = `a.id, a.name, a.app, a.method, a."orgId", a."projectId", a."gatewayId", a."gatewayPoolId",
	a."encryptedCredentials", a.description, a.version, a."createdAt", a."updatedAt", a."isPlatformManagedCredentials", a."isAutoRotationEnabled"`

func (s *postgres) FindByID(ctx context.Context, id uuid.UUID) (*models.Connection, error) {
	return s.find(ctx, `a.id = @id`, pgx.NamedArgs{"id": id})
}

func (s *postgres) FindByName(ctx context.Context, orgID uuid.UUID, projectID, name string) (*models.Connection, error) {
	return s.find(ctx, `a.name = @name AND
		(CASE WHEN @projectId::text = '' THEN a."orgId" = @orgId AND a."projectId" IS NULL ELSE a."projectId" = @projectId END)`,
		pgx.NamedArgs{"name": name, "orgId": orgID, "projectId": projectID})
}

func (s *postgres) find(ctx context.Context, predicate string, args pgx.NamedArgs) (*models.Connection, error) {
	rows, err := s.conn.Reader(pgtx.Replica).Query(ctx, "SELECT "+connectionColumns+" FROM app_connections a WHERE "+predicate, args)
	if err != nil {
		return nil, errutil.DatabaseErr("Failed to query app connections").WithErrf("appconnproviders.FindByID: %w", err)
	}
	r, err := pgx.CollectExactlyOneRow(rows, pgx.RowToStructByName[row])
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, nil //nolint:nilnil // absent row is not an error, see Store
	}
	if err != nil {
		return nil, errutil.DatabaseErr("Failed to query app connections").WithErrf("appconnproviders.FindByID: %w", err)
	}
	return models.Restore(r.record()), nil
}

func (r *row) record() models.Record {
	return models.Record{
		ID: r.ID, Name: r.Name, App: models.App(r.App), Method: r.Method, OrgID: r.OrgID, ProjectID: r.ProjectID,
		GatewayID: r.GatewayID, GatewayPoolID: r.GatewayPoolID, EncryptedCredentials: r.EncryptedCredentials,
		Description: r.Description, Version: r.Version, CreatedAt: r.CreatedAt, UpdatedAt: r.UpdatedAt,
		PlatformManaged: r.PlatformManaged, AutoRotation: r.AutoRotation,
	}
}

func (s *postgres) List(ctx context.Context, app models.App, orgID uuid.UUID, projectID string, available bool) ([]*models.Connection, error) {
	type listing struct {
		row
		ProjectName *string `db:"projectName"`
		ProjectType *string `db:"projectType"`
		ProjectSlug *string `db:"projectSlug"`
	}
	rows, err := s.conn.Reader(pgtx.Replica).Query(ctx, `SELECT `+connectionColumns+`,
		p.name AS "projectName", p.type AS "projectType", p.slug AS "projectSlug"
		FROM app_connections a LEFT JOIN projects p ON p.id = a."projectId"
		WHERE a.app = @app
			AND (CASE WHEN @projectId::text = '' THEN a."orgId" = @orgId AND (NOT @available OR a."projectId" IS NULL) ELSE a."projectId" = @projectId END)
			AND (@available OR p."deleteAfter" IS NULL)
		ORDER BY lower(a.name), a.id`, pgx.NamedArgs{"app": string(app), "orgId": orgID, "projectId": projectID, "available": available})
	if err != nil {
		return nil, errutil.DatabaseErr("Failed to query app connections").WithErrf("appconnproviders.List: %w", err)
	}
	found, err := pgx.CollectRows(rows, pgx.RowToStructByName[listing])
	if err != nil {
		return nil, errutil.DatabaseErr("Failed to query app connections").WithErrf("appconnproviders.List: %w", err)
	}
	connections := make([]*models.Connection, 0, len(found))
	for i := range found {
		r := &found[i]
		rec := r.record()
		if rec.ProjectID != nil && r.ProjectName != nil && r.ProjectType != nil && r.ProjectSlug != nil {
			rec.Project = &models.Project{ID: *rec.ProjectID, Name: *r.ProjectName, Type: *r.ProjectType, Slug: *r.ProjectSlug}
		}
		connections = append(connections, models.Restore(rec))
	}
	return connections, nil
}

func (s *postgres) ReplaceCredentials(ctx context.Context, id uuid.UUID, encrypted, ifCurrent []byte) (bool, error) {
	tag, err := s.conn.Writer().Exec(ctx, `
		UPDATE app_connections SET "encryptedCredentials" = @encrypted, "updatedAt" = NOW()
		WHERE id = @id AND (@ifCurrent::bytea IS NULL OR "encryptedCredentials" = @ifCurrent)`,
		pgx.NamedArgs{"id": id, "encrypted": encrypted, "ifCurrent": ifCurrent})
	if err != nil {
		return false, errutil.DatabaseErr("Failed to update app connection").WithErrf("appconnproviders.ReplaceCredentials: %w", err)
	}
	return tag.RowsAffected() == 1, nil
}
