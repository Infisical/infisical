package store

import (
	"context"
	"errors"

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
}

func (s *postgres) FindByID(ctx context.Context, id uuid.UUID) (*models.Connection, error) {
	rows, err := s.conn.Reader(pgtx.Replica).Query(ctx, `
		SELECT id, name, app, method, "orgId", "projectId", "gatewayId", "gatewayPoolId", "encryptedCredentials"
		FROM app_connections WHERE id = @id`, pgx.NamedArgs{"id": id})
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
	return models.Restore(models.Record{
		ID: r.ID, Name: r.Name, App: models.App(r.App), Method: r.Method, OrgID: r.OrgID, ProjectID: r.ProjectID,
		GatewayID: r.GatewayID, GatewayPoolID: r.GatewayPoolID, EncryptedCredentials: r.EncryptedCredentials,
	}), nil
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
