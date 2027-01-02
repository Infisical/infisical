package store

import (
	"context"
	"encoding/json"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	"github.com/infisical/api/internal/domain/platform/auditlogstream/models"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

type postgres struct{ conn pgtx.Conn }

// NewPostgres returns the Store backed by the audit_log_streams table.
func NewPostgres(conn pgtx.Conn) Store { return &postgres{conn: conn} }

const columns = `id, "orgId", provider, "encryptedCredentials", "streamMode", filters, "failingSince", "lastDeliveryError", "createdAt", "updatedAt"`

type row struct {
	ID                   uuid.UUID       `db:"id"`
	OrgID                uuid.UUID       `db:"orgId"`
	Provider             string          `db:"provider"`
	EncryptedCredentials []byte          `db:"encryptedCredentials"`
	StreamMode           string          `db:"streamMode"`
	Filters              json.RawMessage `db:"filters"`
	FailingSince         *time.Time      `db:"failingSince"`
	LastDeliveryError    *string         `db:"lastDeliveryError"`
	CreatedAt            time.Time       `db:"createdAt"`
	UpdatedAt            time.Time       `db:"updatedAt"`
}

func (r *row) model() (*models.Stream, error) {
	return models.RestoreStream(&models.Record{
		ID: r.ID, OrgID: r.OrgID, Provider: r.Provider, EncryptedCredentials: r.EncryptedCredentials, Mode: r.StreamMode,
		Filters: r.Filters, FailingSince: r.FailingSince, LastDeliveryError: r.LastDeliveryError,
		CreatedAt: r.CreatedAt, UpdatedAt: r.UpdatedAt,
	})
}

func many(rows pgx.Rows, queryErr error, op string) ([]*models.Stream, error) {
	if queryErr != nil {
		return nil, errutil.DatabaseErr("Failed to query audit log streams").WithErrf("%s: %w", op, queryErr)
	}
	found, err := pgx.CollectRows(rows, pgx.RowToStructByName[row])
	if err != nil {
		return nil, errutil.DatabaseErr("Failed to query audit log streams").WithErrf("%s: %w", op, err)
	}
	streams := make([]*models.Stream, 0, len(found))
	for i := range found {
		stream, err := found[i].model()
		if err != nil {
			return nil, errutil.DatabaseErr("Failed to read audit log stream").WithErrf("%s(id=%s): %w", op, found[i].ID, err)
		}
		streams = append(streams, stream)
	}
	return streams, nil
}

func one(rows pgx.Rows, queryErr error, op string) (*models.Stream, error) {
	streams, err := many(rows, queryErr, op)
	if err != nil || len(streams) == 0 {
		return nil, err
	}
	return streams[0], nil
}

// nullableJSON keeps "no filters" a SQL NULL rather than a JSON null.
func nullableJSON(raw json.RawMessage) any {
	if raw == nil {
		return nil
	}
	return raw
}

func (s *postgres) Insert(ctx context.Context, stream *models.Stream) (*models.Stream, error) {
	rec := stream.Record()
	rows, err := s.conn.Writer().Query(ctx, `
		INSERT INTO audit_log_streams (id, "orgId", provider, "encryptedCredentials", "streamMode", filters, "failingSince", "lastDeliveryError")
		VALUES (@id, @orgId, @provider, @encryptedCredentials, @streamMode, @filters, @failingSince, @lastDeliveryError)
		RETURNING `+columns, pgx.NamedArgs{
		"id": rec.ID, "orgId": rec.OrgID, "provider": rec.Provider, "encryptedCredentials": rec.EncryptedCredentials,
		"streamMode": rec.Mode, "filters": nullableJSON(rec.Filters), "failingSince": rec.FailingSince, "lastDeliveryError": rec.LastDeliveryError,
	})
	return one(rows, err, "auditlogstream.Insert")
}

func (s *postgres) Update(ctx context.Context, stream *models.Stream) (*models.Stream, error) {
	rec := stream.Record()
	rows, err := s.conn.Writer().Query(ctx, `
		UPDATE audit_log_streams
		SET "encryptedCredentials" = @encryptedCredentials, "streamMode" = @streamMode, filters = @filters,
			"failingSince" = @failingSince, "lastDeliveryError" = @lastDeliveryError
		WHERE id = @id
		RETURNING `+columns, pgx.NamedArgs{
		"id": rec.ID, "encryptedCredentials": rec.EncryptedCredentials, "streamMode": rec.Mode,
		"filters": nullableJSON(rec.Filters), "failingSince": rec.FailingSince, "lastDeliveryError": rec.LastDeliveryError,
	})
	return one(rows, err, "auditlogstream.Update")
}

func (s *postgres) DeleteByID(ctx context.Context, id uuid.UUID) (*models.Stream, error) {
	rows, err := s.conn.Writer().Query(ctx, `DELETE FROM audit_log_streams WHERE id = @id RETURNING `+columns, pgx.NamedArgs{"id": id})
	return one(rows, err, "auditlogstream.DeleteByID")
}

func (s *postgres) FindByID(ctx context.Context, id uuid.UUID, from pgtx.ReadFrom) (*models.Stream, error) {
	rows, err := s.conn.Reader(from).Query(ctx, `SELECT `+columns+` FROM audit_log_streams WHERE id = @id`, pgx.NamedArgs{"id": id})
	return one(rows, err, "auditlogstream.FindByID")
}

func (s *postgres) FindByIDForUpdate(ctx context.Context, id uuid.UUID) (*models.Stream, error) {
	rows, err := s.conn.Writer().Query(ctx, `SELECT `+columns+` FROM audit_log_streams WHERE id = @id FOR UPDATE`, pgx.NamedArgs{"id": id})
	return one(rows, err, "auditlogstream.FindByIDForUpdate")
}

func (s *postgres) ListByOrg(ctx context.Context, orgID uuid.UUID, from pgtx.ReadFrom) ([]*models.Stream, error) {
	return s.ListByOrgIDs(ctx, []uuid.UUID{orgID}, from)
}

func (s *postgres) ListByOrgIDs(ctx context.Context, orgIDs []uuid.UUID, from pgtx.ReadFrom) ([]*models.Stream, error) {
	if len(orgIDs) == 0 {
		return nil, nil
	}
	rows, err := s.conn.Reader(from).Query(ctx, `SELECT `+columns+` FROM audit_log_streams WHERE "orgId" = ANY(@orgIds)`, pgx.NamedArgs{"orgIds": orgIDs})
	return many(rows, err, "auditlogstream.ListByOrgIDs")
}

func (s *postgres) MarkFailing(ctx context.Context, id uuid.UUID, errorMessage string) (*time.Time, error) {
	args := pgx.NamedArgs{"id": id, "error": errorMessage}
	var failingSince time.Time
	err := s.conn.Writer().QueryRow(ctx, `
		UPDATE audit_log_streams SET "failingSince" = now(), "lastDeliveryError" = @error
		WHERE id = @id AND "failingSince" IS NULL
		RETURNING "failingSince"`, args).Scan(&failingSince)
	if err == nil {
		return &failingSince, nil
	}
	if err != pgx.ErrNoRows { //nolint:errorlint // Scan returns the sentinel unwrapped
		return nil, errutil.DatabaseErr("Failed to mark audit log stream failing").WithErrf("auditlogstream.MarkFailing(id=%s): %w", id, err)
	}
	// Guarded so a credential update that cleared the health fields between the two statements is
	// not undone, since ClearFailing would then never clear the stale error.
	if _, err := s.conn.Writer().Exec(ctx, `
		UPDATE audit_log_streams SET "lastDeliveryError" = @error WHERE id = @id AND "failingSince" IS NOT NULL`, args); err != nil {
		return nil, errutil.DatabaseErr("Failed to mark audit log stream failing").WithErrf("auditlogstream.MarkFailing(id=%s): %w", id, err)
	}
	return nil, nil //nolint:nilnil // nil means the stream was already failing
}

func (s *postgres) ClearFailing(ctx context.Context, id uuid.UUID) error {
	if _, err := s.conn.Writer().Exec(ctx, `
		UPDATE audit_log_streams SET "failingSince" = NULL, "lastDeliveryError" = NULL
		WHERE id = @id AND "failingSince" IS NOT NULL`, pgx.NamedArgs{"id": id}); err != nil {
		return errutil.DatabaseErr("Failed to clear audit log stream failure").WithErrf("auditlogstream.ClearFailing(id=%s): %w", id, err)
	}
	return nil
}
