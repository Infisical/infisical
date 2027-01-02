// Package store reads PKI syncs and the certificates linked to them.
package store

import (
	"context"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/certificates/pkisync/models"
	"github.com/infisical/api/internal/platform/permission/casl"
)

// MatchScope limits a certificate match to one application of a project.
type MatchScope struct {
	ProjectID     string
	ApplicationID uuid.UUID
}

// ReadFilter is the actor's conditional read permission on certificates, applied in SQL. Nil reads every
// certificate.
type ReadFilter = *casl.RuleFilters

// ListFilter narrows a project's syncs. A nil ApplicationID lists syncs of every scope.
type ListFilter struct {
	ProjectID     string
	ApplicationID *uuid.UUID
	IDs           []uuid.UUID
	Destination   *models.Destination
}

type Store interface {
	FindByID(ctx context.Context, id uuid.UUID) (*models.Sync, error)
	List(ctx context.Context, f ListFilter) ([]*models.Sync, error)
	// ListCertificates pages the live certificates of a sync, default-marked links first, then newest.
	ListCertificates(ctx context.Context, syncID uuid.UUID, offset, limit int) ([]models.SyncedCertificate, int, error)
	// LockProjectDeletes serializes sync deletions in a project for the rest of the transaction.
	LockProjectDeletes(ctx context.Context, projectID string) error
	// Delete removes the sync and, by cascade, its certificate links. It reports whether a row was deleted.
	Delete(ctx context.Context, id uuid.UUID) (bool, error)
	// MarkSyncPending clears the last sync message and sets the sync status to pending before a sync is queued.
	MarkSyncPending(ctx context.Context, id uuid.UUID) error

	// MatchCertificates lists the live certificates (active, unexpired, not renewed, not deleted) the
	// filters select, by common name. A limit of zero lists every match.
	MatchCertificates(ctx context.Context, filters *models.Filters, scope MatchScope, read ReadFilter, offset, limit int) ([]models.MatchedCertificate, error)
	CountMatchingCertificates(ctx context.Context, filters *models.Filters, scope MatchScope, read ReadFilter) (int, error)
	// ReadableCertificateIDs keeps the ids of the project's certificates the read filter allows.
	ReadableCertificateIDs(ctx context.Context, projectID string, ids []uuid.UUID, read ReadFilter) ([]uuid.UUID, error)
	// LatestCertificatesByOrderIDs returns, per order, the certificate it holds now: a live one before a
	// deleted one, then the newest.
	LatestCertificatesByOrderIDs(ctx context.Context, scope MatchScope, orderIDs []uuid.UUID, read ReadFilter) ([]models.CertificateOrder, error)
	// FindCertificates returns the project's certificates with the given ids, deleted ones included.
	FindCertificates(ctx context.Context, projectID string, ids []uuid.UUID) ([]models.Certificate, error)
	// ListLinks returns every certificate_syncs row of the sync, read from the primary.
	ListLinks(ctx context.Context, syncID uuid.UUID) ([]models.CertificateLink, error)
	AddLinks(ctx context.Context, syncID uuid.UUID, certificateIDs []uuid.UUID) error
	RemoveLinks(ctx context.Context, syncID uuid.UUID, certificateIDs []uuid.UUID) error
	UpdateFilters(ctx context.Context, syncID uuid.UUID, filters *models.Filters) error
	FindApplication(ctx context.Context, id uuid.UUID) (*models.Application, error)
	// ApplicationProfileIDs returns the ids of the certificate profiles attached to the application.
	ApplicationProfileIDs(ctx context.Context, applicationID uuid.UUID) ([]uuid.UUID, error)
}
