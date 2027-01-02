package store

import (
	"context"
	"errors"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	"github.com/infisical/api/internal/domain/platform/incidentcontacts/models"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

type postgres struct {
	conn pgtx.Conn
}

func NewPostgres(conn pgtx.Conn) Store { return &postgres{conn: conn} }

const columns = `id, "orgId", email, "createdAt", "updatedAt"`

type row struct {
	ID        uuid.UUID `db:"id"`
	OrgID     uuid.UUID `db:"orgId"`
	Email     string    `db:"email"`
	CreatedAt time.Time `db:"createdAt"`
	UpdatedAt time.Time `db:"updatedAt"`
}

func (r *row) model() *models.Contact {
	return models.Restore(models.Record{ID: r.ID, OrgID: r.OrgID, Email: r.Email, CreatedAt: r.CreatedAt, UpdatedAt: r.UpdatedAt})
}

func one(rows pgx.Rows, queryErr error, op string) (*models.Contact, error) {
	if queryErr != nil {
		return nil, errutil.DatabaseErr("Failed to query incident contacts").WithErrf("%s: %w", op, queryErr)
	}
	r, err := pgx.CollectExactlyOneRow(rows, pgx.RowToStructByName[row])
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, nil //nolint:nilnil // absent row is not an error, see Store
	}
	if err != nil {
		return nil, errutil.DatabaseErr("Failed to query incident contacts").WithErrf("%s: %w", op, err)
	}
	return r.model(), nil
}

func (s *postgres) ListByOrg(ctx context.Context, orgID uuid.UUID) ([]*models.Contact, error) {
	rows, err := s.conn.Reader(pgtx.Replica).Query(ctx,
		`SELECT `+columns+` FROM incident_contacts WHERE "orgId" = @orgId`, pgx.NamedArgs{"orgId": orgID})
	if err != nil {
		return nil, errutil.DatabaseErr("Failed to query incident contacts").WithErrf("incidentcontacts.ListByOrg: %w", err)
	}
	found, err := pgx.CollectRows(rows, pgx.RowToStructByName[row])
	if err != nil {
		return nil, errutil.DatabaseErr("Failed to query incident contacts").WithErrf("incidentcontacts.ListByOrg: %w", err)
	}
	contacts := make([]*models.Contact, len(found))
	for i := range found {
		contacts[i] = found[i].model()
	}
	return contacts, nil
}

func (s *postgres) FindByEmail(ctx context.Context, orgID uuid.UUID, email string) (*models.Contact, error) {
	rows, err := s.conn.Reader(pgtx.Replica).Query(ctx,
		`SELECT `+columns+` FROM incident_contacts WHERE "orgId" = @orgId AND email = @email LIMIT 1`,
		pgx.NamedArgs{"orgId": orgID, "email": email})
	return one(rows, err, "incidentcontacts.FindByEmail")
}

func (s *postgres) CountInOrgTree(ctx context.Context, rootOrgID uuid.UUID) (int, error) {
	var count int
	// Read on the primary: the count guards the insert that follows it.
	err := s.conn.Reader(pgtx.Primary).QueryRow(ctx, `
		SELECT count(*) FROM incident_contacts
		WHERE "orgId" IN (SELECT id FROM organizations WHERE id = @rootOrgId OR "rootOrgId" = @rootOrgId)`,
		pgx.NamedArgs{"rootOrgId": rootOrgID}).Scan(&count)
	if err != nil {
		return 0, errutil.DatabaseErr("Failed to count incident contacts").WithErrf("incidentcontacts.CountInOrgTree: %w", err)
	}
	return count, nil
}

func (s *postgres) Insert(ctx context.Context, contact *models.Contact) (*models.Contact, error) {
	rec := contact.Record()
	rows, err := s.conn.Writer().Query(ctx, `
		INSERT INTO incident_contacts (id, "orgId", email, "createdAt", "updatedAt")
		VALUES (@id, @orgId, @email, @createdAt, @updatedAt)
		RETURNING `+columns,
		pgx.NamedArgs{"id": rec.ID, "orgId": rec.OrgID, "email": rec.Email, "createdAt": rec.CreatedAt, "updatedAt": rec.UpdatedAt})
	return one(rows, err, "incidentcontacts.Insert")
}

func (s *postgres) Delete(ctx context.Context, orgID, id uuid.UUID) (*models.Contact, error) {
	rows, err := s.conn.Writer().Query(ctx,
		`DELETE FROM incident_contacts WHERE "orgId" = @orgId AND id = @id RETURNING `+columns,
		pgx.NamedArgs{"orgId": orgID, "id": id})
	return one(rows, err, "incidentcontacts.Delete")
}
