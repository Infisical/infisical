// Package store counts what an instance holds for its usage report.
package store

import (
	"context"

	"github.com/infisical/api/internal/domain/platform/usagereport/models"
)

// Store reads instance-wide counts. It owns no table: every count is over another domain's rows.
type Store interface {
	// Usage counts users (ghost users excluded), identities, projects, secrets, secret syncs,
	// dynamic secrets and secret rotations across the whole instance.
	Usage(ctx context.Context) (*models.Usage, error)
}
