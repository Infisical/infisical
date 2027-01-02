// Package store reads and creates Secret Scanning projects.
package store

import (
	"context"

	"github.com/infisical/api/internal/domain/secretscanning/instance/models"
)

// Store is the persistence of Secret Scanning projects and the admin memberships created with them.
type Store interface {
	// ListProjects returns the organization's Secret Scanning projects, newest first.
	ListProjects(ctx context.Context, orgID string) ([]models.Project, error)
	// FindActiveProjectID returns the newest Secret Scanning project of the organization, or nil.
	FindActiveProjectID(ctx context.Context, orgID string) (*string, error)
	// FindProject returns the Secret Scanning project with the ID, or nil when there is none or it has another type.
	FindProject(ctx context.Context, projectID string) (*models.Project, error)

	// LockProjectCreation takes the advisory lock createProject takes, for the rest of the transaction.
	LockProjectCreation(ctx context.Context, orgID string) error
	CreateProject(ctx context.Context, orgID, slug string) (*models.Project, error)
	// ListOrgAdmins returns the active principals holding the permanent org admin role, one entry each.
	ListOrgAdmins(ctx context.Context, orgID string) ([]models.AdminActor, error)
	// AddProjectAdmins gives each actor an active project membership with the admin role.
	AddProjectAdmins(ctx context.Context, orgID, projectID string, admins []models.AdminActor) error
}
