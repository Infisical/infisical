// Package store persists PKI alerts (pki_alerts_v2, pki_alert_channels, pki_alert_history) and matches
// certificates against their filters.
package store

import (
	"context"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/certificates/pkialert/models"
)

// ListFilter narrows a project's alerts. ApplicationID nil lists every alert of the project.
type ListFilter struct {
	ProjectID     string
	ApplicationID *uuid.UUID
	Search        *string
	EventType     *models.EventType
	Enabled       *bool
	Limit         int
	Offset        int
}

// Store is the persistence contract; every implementation passes pkialerttest.RunStoreContract.
// Lookups return (nil, nil) when nothing matches.
type Store interface {
	// FindByID returns the alert with its channels, application name and last run.
	FindByID(ctx context.Context, id uuid.UUID) (*models.Alert, error)
	// List returns one page of alerts, newest first, and the total that match.
	List(ctx context.Context, f ListFilter) ([]*models.Alert, int, error)
	Delete(ctx context.Context, id uuid.UUID) error
	// MatchCertificates returns one page of matching internal CAs then certificates, each ordered by
	// expiry, and the total that match.
	MatchCertificates(ctx context.Context, q models.MatchQuery) ([]models.MatchedCertificate, int, error)
}
