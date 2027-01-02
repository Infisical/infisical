// Package store counts an organization's resources per product.
package store

import (
	"context"

	"github.com/infisical/api/internal/domain/platform/orgstats/models"
)

// Store owns no table: every count is over another domain's rows, scoped to the organization's
// live projects of the product.
type Store interface {
	// Stats counts everything except ScanningFindings, which is left at zero.
	Stats(ctx context.Context, orgID string) (*models.Stats, error)
	// ScanningFindings is separate because findings grow with every scan and the caller caches it.
	ScanningFindings(ctx context.Context, orgID string) (int, error)
}
