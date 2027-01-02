package store

import (
	"context"
	"errors"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	"github.com/infisical/api/internal/domain/certificates/legacypkialert/models"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

type postgres struct{ conn pgtx.Conn }

func NewPostgres(conn pgtx.Conn) Store { return &postgres{conn: conn} }

const columns = `id, "createdAt", "updatedAt", "projectId", "pkiCollectionId", name, "alertBeforeDays", "recipientEmails"`

func scanOne(row pgx.Row, op string) (*models.Alert, error) {
	var a models.Alert
	err := row.Scan(&a.ID, &a.CreatedAt, &a.UpdatedAt, &a.ProjectID, &a.CollectionID, &a.Name, &a.AlertBeforeDays, &a.RecipientEmails)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, nil //nolint:nilnil // absent alert
	}
	if err != nil {
		return nil, errutil.DatabaseErr("Failed to %s PKI alert", op).WithErrf("legacypkialert.%s: %w", op, err)
	}
	return &a, nil
}

func (s *postgres) FindByID(ctx context.Context, id uuid.UUID) (*models.Alert, error) {
	return scanOne(s.conn.Reader(pgtx.Replica).QueryRow(ctx,
		`SELECT `+columns+` FROM pki_alerts WHERE id = @id`, pgx.NamedArgs{"id": id}), "find")
}

func (s *postgres) Create(ctx context.Context, a models.Alert) (*models.Alert, error) {
	return scanOne(s.conn.Writer().QueryRow(ctx,
		`INSERT INTO pki_alerts ("projectId", "pkiCollectionId", name, "alertBeforeDays", "recipientEmails")
		VALUES (@projectId, @collectionId, @name, @alertBeforeDays, @recipientEmails) RETURNING `+columns, pgx.NamedArgs{
			"projectId": a.ProjectID, "collectionId": a.CollectionID, "name": a.Name,
			"alertBeforeDays": a.AlertBeforeDays, "recipientEmails": a.RecipientEmails,
		}), "create")
}

func (s *postgres) Update(ctx context.Context, id uuid.UUID, c models.Changes) (*models.Alert, error) {
	var emails *string
	if c.Emails != nil {
		joined := models.JoinRecipients(c.Emails)
		emails = &joined
	}
	return scanOne(s.conn.Writer().QueryRow(ctx,
		`UPDATE pki_alerts SET
			name = COALESCE(@name, name),
			"alertBeforeDays" = COALESCE(@alertBeforeDays, "alertBeforeDays"),
			"pkiCollectionId" = COALESCE(@collectionId, "pkiCollectionId"),
			"recipientEmails" = COALESCE(@recipientEmails, "recipientEmails"),
			"updatedAt" = NOW()
		WHERE id = @id RETURNING `+columns, pgx.NamedArgs{
			"id": id, "name": c.Name, "alertBeforeDays": c.AlertBeforeDays, "collectionId": c.CollectionID, "recipientEmails": emails,
		}), "update")
}

func (s *postgres) Delete(ctx context.Context, id uuid.UUID) (*models.Alert, error) {
	return scanOne(s.conn.Writer().QueryRow(ctx, `DELETE FROM pki_alerts WHERE id = @id RETURNING `+columns, pgx.NamedArgs{"id": id}), "delete")
}
