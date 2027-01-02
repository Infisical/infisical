// Package store persists workflow integrations across workflow_integrations, slack_integrations
// and microsoft_teams_integrations, which share the ID.
package store

import (
	"context"

	"github.com/infisical/api/internal/domain/platform/workflowintegration/models"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

// Filter narrows ListByOrg; an empty field matches everything.
type Filter struct {
	Provider models.Provider
	Status   models.Status
}

// Store reads return nil for an absent integration, and lists are oldest first.
type Store interface {
	FindByID(ctx context.Context, id string, from pgtx.ReadFrom) (*models.WorkflowIntegration, error)
	// FindByIDForUpdate locks the row; every write reads through it inside a transaction.
	FindByIDForUpdate(ctx context.Context, id string) (*models.WorkflowIntegration, error)
	ListByOrg(ctx context.Context, orgID string, filter Filter) ([]*models.WorkflowIntegration, error)
	ListByIDs(ctx context.Context, ids []string) ([]*models.WorkflowIntegration, error)
	// CountInOrgTreeOf counts the integrations of the organization's root and all its sub-organizations.
	CountInOrgTreeOf(ctx context.Context, orgID string, from pgtx.ReadFrom) (int, error)
	ListMicrosoftTeamsByTenantID(ctx context.Context, tenantID string, from pgtx.ReadFrom) ([]*models.WorkflowIntegration, error)
	ListSlackWithSlashCommandsByTeamID(ctx context.Context, teamID string) ([]*models.WorkflowIntegration, error)
	// Create and Save answer a taken slug with a 409.
	Create(ctx context.Context, integration *models.WorkflowIntegration) error
	Save(ctx context.Context, integration *models.WorkflowIntegration) error
	Delete(ctx context.Context, id string) error
}

// SlugConflictMessage is the 409 for a slug another integration of the organization holds.
func SlugConflictMessage(slug string) string {
	return "A workflow integration with the slug '" + slug + "' already exists in this organization."
}
