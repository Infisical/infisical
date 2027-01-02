package store

import (
	"context"
	"errors"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

// TemplateLockStore pins the auth template a config is being linked to for the rest of the
// transaction, so the template cannot change or be deleted between being read and being linked.
// Spec: backend/src/domains/platform/machine-identities/ce/data-access/auth-template-lock-store.ts.
type TemplateLockStore interface {
	// FindTemplateUpdatedAtForShare is nil when the template is gone.
	FindTemplateUpdatedAtForShare(ctx context.Context, templateID uuid.UUID) (*time.Time, error)
}

type templateLocks struct{ conn pgtx.Conn }

func NewTemplateLocks(conn pgtx.Conn) TemplateLockStore { return &templateLocks{conn: conn} }

func (s *templateLocks) FindTemplateUpdatedAtForShare(ctx context.Context, templateID uuid.UUID) (*time.Time, error) {
	var updatedAt time.Time
	err := s.conn.Writer().QueryRow(ctx, `SELECT "updatedAt" FROM identity_auth_templates WHERE id = @id FOR SHARE`,
		pgx.NamedArgs{"id": templateID}).Scan(&updatedAt)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, nil
	}
	if err != nil {
		return nil, errutil.DatabaseErr("Failed to lock auth template").WithErrf("templateLocks.FindTemplateUpdatedAtForShare(id=%s): %w", templateID, err)
	}
	return &updatedAt, nil
}
