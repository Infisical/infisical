package store

import (
	"context"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/secretscanning/gitapp/models"
)

type Store interface {
	ListRisks(ctx context.Context, orgID uuid.UUID, filter models.RiskFilter) ([]models.Risk, error)
	// CountRisks counts every risk of the organization, whatever a listing filtered.
	CountRisks(ctx context.Context, orgID uuid.UUID) (int, error)
	// ListRiskRepositories lists the distinct, non-null repositories the organization has risks in, unsorted.
	ListRiskRepositories(ctx context.Context, orgID uuid.UUID) ([]string, error)
	// ListAllRisks lists newest first.
	ListAllRisks(ctx context.Context, orgID uuid.UUID) ([]models.Risk, error)
	FindRisk(ctx context.Context, id uuid.UUID) (*models.Risk, error)
	UpdateRiskStatus(ctx context.Context, id uuid.UUID, status models.RiskStatus, isResolved bool) (*models.Risk, error)

	HasInstallation(ctx context.Context, orgID uuid.UUID) (bool, error)
	// UpsertInstallSession replaces the organization's pending session.
	UpsertInstallSession(ctx context.Context, session models.InstallSession) error
	FindInstallSession(ctx context.Context, sessionID string) (*models.InstallSession, error)
}
