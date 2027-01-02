package store

import (
	"context"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/platform/accesscontrol/models"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

// Roles stores custom roles. Lookups return (nil, nil) when absent.
type Roles interface {
	FindByID(ctx context.Context, owner models.RoleOwner, id uuid.UUID, from pgtx.ReadFrom) (*models.Role, error)
	// FindProjectRole finds a project's role by id alone; it never returns an org's.
	FindProjectRole(ctx context.Context, id uuid.UUID) (*models.Role, error)
	FindBySlug(ctx context.Context, owner models.RoleOwner, slug string) (*models.Role, error)
	// FindBySlugs returns the owner's roles among slugs, ordered by slug.
	FindBySlugs(ctx context.Context, owner models.RoleOwner, slugs []string) ([]*models.Role, error)
	// ListByOwner and ListByProjects order by slug.
	ListByOwner(ctx context.Context, owner models.RoleOwner) ([]*models.Role, error)
	ListByProjects(ctx context.Context, projectIDs []string) ([]*models.Role, error)

	// CountAssignments counts the membership roles that use the role.
	CountAssignments(ctx context.Context, roleID uuid.UUID) (int, error)
	// CountOrgRolesInOrgTree counts the org roles of a root org and its sub-orgs.
	CountOrgRolesInOrgTree(ctx context.Context, rootOrgID uuid.UUID, from pgtx.ReadFrom) (int, error)
	CountProjectRoles(ctx context.Context, projectID string, from pgtx.ReadFrom) (int, error)

	// Insert and Save refuse a slug the owner already uses.
	Insert(ctx context.Context, role *models.Role) (*models.Role, error)
	Save(ctx context.Context, role *models.Role) (*models.Role, error)
	// Delete refuses a role a membership or external group mapping still uses.
	Delete(ctx context.Context, role *models.Role) error
}
