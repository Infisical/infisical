// Package store persists audit reports in the audit_reports table.
package store

import (
	"context"

	"github.com/infisical/api/internal/domain/secretsmanager/auditreport/models"
)

// Page is an offset window, newest report first.
type Page struct {
	Offset int
	Limit  int
}

type Store interface {
	// FindByID returns nil when absent.
	FindByID(ctx context.Context, id string) (*models.Report, error)
	ListByProject(ctx context.Context, projectID string, page Page) ([]models.Report, error)
	CountByProject(ctx context.Context, projectID string) (int, error)
	ListByOrg(ctx context.Context, orgID string, page Page) ([]models.Report, error)
	CountByOrg(ctx context.Context, orgID string) (int, error)
	// LockProjectRequests and LockOrgRequests serialize report requests of one scope until the
	// transaction ends; call them only inside one.
	LockProjectRequests(ctx context.Context, projectID string) error
	LockOrgRequests(ctx context.Context, orgID string) error
	// CountInFlightByProject and CountInFlightByOrg count pending and processing reports; they
	// guard an insert, so they read the connection the insert uses.
	CountInFlightByProject(ctx context.Context, projectID string) (int, error)
	CountInFlightByOrg(ctx context.Context, orgID string) (int, error)
	Create(ctx context.Context, r *models.Report) (*models.Report, error)
	Delete(ctx context.Context, id string) error

	// MarkProcessing, MarkDelivered and MarkFailed record the generation worker's progress.
	MarkProcessing(ctx context.Context, id string) error
	MarkDelivered(ctx context.Context, id string, status models.Status, results []models.ResultEntry) error
	MarkFailed(ctx context.Context, id, message string) error
}
