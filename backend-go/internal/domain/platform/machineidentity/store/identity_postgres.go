package store

import (
	"context"
	"errors"
	"time"

	"github.com/jackc/pgx/v5"

	"github.com/infisical/api/internal/domain/platform/machineidentity/models"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/pg"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

type identityPostgres struct{ conn pgtx.Conn }

func NewIdentityPostgres(conn pgtx.Conn) IdentityStore { return &identityPostgres{conn: conn} }

const identityColumns = `id, name, "orgId", "projectId", "hasDeleteProtection", "isDisabled", "authMethod", "createdAt", "updatedAt", xmin::text AS version`

type identityRow struct {
	ID                  string    `db:"id"`
	Name                string    `db:"name"`
	OrgID               string    `db:"orgId"`
	ProjectID           *string   `db:"projectId"`
	HasDeleteProtection bool      `db:"hasDeleteProtection"`
	IsDisabled          bool      `db:"isDisabled"`
	AuthMethod          *string   `db:"authMethod"`
	CreatedAt           time.Time `db:"createdAt"`
	UpdatedAt           time.Time `db:"updatedAt"`
	Version             string    `db:"version"`
}

func (r *identityRow) model() *models.Identity {
	return models.RestoreIdentity(models.IdentityRecord{
		ID: r.ID, Name: r.Name, OrgID: r.OrgID, ProjectID: r.ProjectID, HasDeleteProtection: r.HasDeleteProtection,
		IsDisabled: r.IsDisabled, AuthMethod: r.AuthMethod, CreatedAt: r.CreatedAt, UpdatedAt: r.UpdatedAt, Version: r.Version,
	})
}

func identityErr(op string, err error) error {
	return errutil.DatabaseErr("Failed to query identities").WithErrf("%s: %w", op, err)
}

func (s *identityPostgres) findByID(ctx context.Context, db pg.Querier, identityID string) (*models.Identity, error) {
	if !isUUID(identityID) {
		return nil, nil //nolint:nilnil // absent row
	}
	rows, err := db.Query(ctx, `SELECT `+identityColumns+` FROM identities WHERE id = @id`, pgx.NamedArgs{"id": identityID})
	if err != nil {
		return nil, identityErr("identity.FindByID", err)
	}
	r, err := pgx.CollectExactlyOneRow(rows, pgx.RowToStructByName[identityRow])
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, nil //nolint:nilnil // absent row
	}
	if err != nil {
		return nil, identityErr("identity.FindByID", err)
	}
	return r.model(), nil
}

func (s *identityPostgres) FindByID(ctx context.Context, identityID string) (*models.Identity, error) {
	return s.findByID(ctx, s.conn.Reader(pgtx.Replica), identityID)
}

func (s *identityPostgres) FindByIDOnPrimary(ctx context.Context, identityID string) (*models.Identity, error) {
	return s.findByID(ctx, s.conn.Reader(pgtx.Primary), identityID)
}

func (s *identityPostgres) FindByIDs(ctx context.Context, identityIDs []string) ([]*models.Identity, error) {
	ids := make([]string, 0, len(identityIDs))
	for _, id := range identityIDs {
		if isUUID(id) {
			ids = append(ids, id)
		}
	}
	if len(ids) == 0 {
		return nil, nil
	}
	rows, err := s.conn.Reader(pgtx.Replica).Query(ctx, `SELECT `+identityColumns+` FROM identities WHERE id = ANY(@ids::uuid[])`, pgx.NamedArgs{"ids": ids})
	if err != nil {
		return nil, identityErr("identity.FindByIDs", err)
	}
	found, err := pgx.CollectRows(rows, pgx.RowToStructByName[identityRow])
	if err != nil {
		return nil, identityErr("identity.FindByIDs", err)
	}
	identities := make([]*models.Identity, len(found))
	for i := range found {
		identities[i] = found[i].model()
	}
	return identities, nil
}

func (s *identityPostgres) Insert(ctx context.Context, identity *models.Identity) error {
	r := identity.Record()
	_, err := s.conn.Writer().Exec(ctx, `
		INSERT INTO identities (id, name, "orgId", "projectId", "hasDeleteProtection", "isDisabled", "authMethod", "createdAt", "updatedAt")
		VALUES (@id, @name, @orgId, @projectId, @hasDeleteProtection, @isDisabled, @authMethod, @createdAt, @updatedAt)`,
		pgx.NamedArgs{
			"id": r.ID, "name": r.Name, "orgId": r.OrgID, "projectId": r.ProjectID, "hasDeleteProtection": r.HasDeleteProtection,
			"isDisabled": r.IsDisabled, "authMethod": r.AuthMethod, "createdAt": r.CreatedAt, "updatedAt": r.UpdatedAt,
		})
	if err != nil {
		return identityErr("identity.Insert", err)
	}
	return nil
}

func (s *identityPostgres) Update(ctx context.Context, identity *models.Identity) error {
	r := identity.Record()
	if r.Version == "" {
		return errutil.InternalServer("Identity was saved without being read from its store")
	}
	db := s.conn.Writer()
	tag, err := db.Exec(ctx, `
		UPDATE identities SET name = @name, "hasDeleteProtection" = @hasDeleteProtection, "isDisabled" = @isDisabled
		WHERE id = @id AND xmin::text = @version`,
		pgx.NamedArgs{"id": r.ID, "name": r.Name, "hasDeleteProtection": r.HasDeleteProtection, "isDisabled": r.IsDisabled, "version": r.Version})
	if err != nil {
		return identityErr("identity.Update", err)
	}
	if tag.RowsAffected() > 0 {
		return nil
	}
	var exists bool
	if err := db.QueryRow(ctx, `SELECT EXISTS (SELECT 1 FROM identities WHERE id = @id)`, pgx.NamedArgs{"id": r.ID}).Scan(&exists); err != nil {
		return identityErr("identity.Update exists", err)
	}
	if exists {
		return models.StaleSaveError("The identity")
	}
	return models.GoneSaveError("The identity")
}

func (s *identityPostgres) DeleteByID(ctx context.Context, identityID string) (bool, error) {
	if !isUUID(identityID) {
		return false, nil
	}
	tag, err := s.conn.Writer().Exec(ctx, `DELETE FROM identities WHERE id = @id`, pgx.NamedArgs{"id": identityID})
	if err != nil {
		return false, identityErr("identity.DeleteByID", err)
	}
	return tag.RowsAffected() > 0, nil
}
