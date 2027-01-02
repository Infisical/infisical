package store

import (
	"context"
	"encoding/json"
	"errors"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"

	"github.com/infisical/api/internal/domain/pam/deviceposture/models"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

type Postgres struct{ conn pgtx.Conn }

func NewPostgres(conn pgtx.Conn) *Postgres { return &Postgres{conn: conn} }

const columns = `id, "projectId", "accountId", "userId", code, "accessType", "forRequest", status, message, checks,
	"expiresAt", "completedAt", "createdAt"`

type checkRow struct {
	Provider string `json:"provider"`
	Check    string `json:"check"`
	Label    string `json:"label"`
	Passed   bool   `json:"passed"`
	Detail   string `json:"detail"`
}

func scan(row pgx.Row) (*models.Verification, error) {
	var (
		r      models.Record
		status string
		checks []byte
	)
	if err := row.Scan(&r.ID, &r.ProjectID, &r.AccountID, &r.UserID, &r.Code, &r.AccessType, &r.ForRequest, &status,
		&r.Message, &checks, &r.ExpiresAt, &r.CompletedAt, &r.CreatedAt); err != nil {
		return nil, err
	}
	r.Status = models.Status(status)
	var rows []checkRow
	if len(checks) > 0 && json.Unmarshal(checks, &rows) == nil {
		for _, c := range rows {
			r.Checks = append(r.Checks, models.CheckResult(c))
		}
	}
	return models.Restore(&r), nil
}

func (p *Postgres) Create(ctx context.Context, v *models.Verification) (*models.Verification, error) {
	r := v.Record()
	var checks any
	if r.Checks != nil {
		rows := make([]checkRow, 0, len(r.Checks))
		for _, c := range r.Checks {
			rows = append(rows, checkRow(c))
		}
		checks = rows
	}
	out, err := scan(p.conn.Writer().QueryRow(ctx, `
		INSERT INTO pam_device_verifications (id, "projectId", "accountId", "userId", code, "accessType", "forRequest",
			status, message, checks, "expiresAt", "completedAt")
		VALUES (@id, @projectId, @accountId, @userId, @code, @accessType, @forRequest, @status, @message, @checks,
			@expiresAt, @completedAt)
		RETURNING `+columns, pgx.NamedArgs{
		"id": r.ID, "projectId": r.ProjectID, "accountId": r.AccountID, "userId": r.UserID, "code": r.Code,
		"accessType": r.AccessType, "forRequest": r.ForRequest, "status": string(r.Status), "message": r.Message,
		"checks": checks, "expiresAt": r.ExpiresAt, "completedAt": r.CompletedAt,
	}))
	var pgErr *pgconn.PgError
	if errors.As(err, &pgErr) && pgErr.ConstraintName == "pam_device_verifications_code_unique" {
		return nil, ErrCodeTaken
	}
	if err != nil {
		return nil, errutil.DatabaseErr("Failed to create PAM device verification").WithErrf("deviceposture.Postgres.Create: %w", err)
	}
	return out, nil
}

func (p *Postgres) FindByID(ctx context.Context, id uuid.UUID) (*models.Verification, error) {
	// A check is read right after it is written, so this reads the primary rather than a lagging replica.
	v, err := scan(p.conn.Reader(pgtx.Primary).QueryRow(ctx,
		`SELECT `+columns+` FROM pam_device_verifications WHERE id = @id`, pgx.NamedArgs{"id": id}))
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, nil
	}
	if err != nil {
		return nil, errutil.DatabaseErr("Failed to find PAM device verification").WithErrf("deviceposture.Postgres.FindByID(id=%s): %w", id, err)
	}
	return v, nil
}
