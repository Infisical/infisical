package service

import (
	"context"
	"fmt"
	"slices"
	"strings"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/platform/accesscontrol/models"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/permission/casl"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

// RoleStore is the part of store.Roles the service uses.
type RoleStore interface {
	FindByID(ctx context.Context, owner models.RoleOwner, id uuid.UUID, from pgtx.ReadFrom) (*models.Role, error)
	FindProjectRole(ctx context.Context, id uuid.UUID) (*models.Role, error)
	FindBySlug(ctx context.Context, owner models.RoleOwner, slug string) (*models.Role, error)
	FindBySlugs(ctx context.Context, owner models.RoleOwner, slugs []string) ([]*models.Role, error)
	ListByOwner(ctx context.Context, owner models.RoleOwner) ([]*models.Role, error)
	ListByProjects(ctx context.Context, projectIDs []string) ([]*models.Role, error)
	CountAssignments(ctx context.Context, roleID uuid.UUID) (int, error)
	CountOrgRolesInOrgTree(ctx context.Context, rootOrgID uuid.UUID, from pgtx.ReadFrom) (int, error)
	CountProjectRoles(ctx context.Context, projectID string, from pgtx.ReadFrom) (int, error)
	Insert(ctx context.Context, role *models.Role) (*models.Role, error)
	Save(ctx context.Context, role *models.Role) (*models.Role, error)
	Delete(ctx context.Context, role *models.Role) error
}

// Roles manages custom roles for any owner. It keeps only the rules every custom role follows; who may
// manage roles, the plan and the built-in roles belong to the scope owner calling it.
type Roles struct {
	store RoleStore
}

func NewRoles(store RoleStore) *Roles { return &Roles{store: store} }

// ResolvedRole is a role slug with what it grants. Role is nil for a built-in slug.
type ResolvedRole struct {
	Slug  string
	Grant models.Grant
	Role  *models.Role
}

func ownerLabel(owner models.RoleOwner) string {
	if owner.IsProject() {
		return fmt.Sprintf("project with ID '%s'", owner.ProjectID)
	}
	return fmt.Sprintf("organization with ID '%s'", owner.OrgID)
}

// Resolve reads every slug outside builtInSlugs as one of the owner's custom roles, keeping the order
// of slugs. A custom slug with no role is refused, or left out when ignoreUnresolved is set.
func (s *Roles) Resolve(ctx context.Context, owner models.RoleOwner, slugs, builtInSlugs []string, ignoreUnresolved bool) ([]ResolvedRole, error) {
	var customSlugs []string
	for _, slug := range slugs {
		if !slices.Contains(builtInSlugs, slug) {
			customSlugs = append(customSlugs, slug)
		}
	}
	bySlug := map[string]*models.Role{}
	if len(customSlugs) > 0 {
		roles, err := s.store.FindBySlugs(ctx, owner, customSlugs)
		if err != nil {
			return nil, err
		}
		for _, role := range roles {
			bySlug[role.Slug()] = role
		}
	}
	var missing []string
	for _, slug := range customSlugs {
		if bySlug[slug] == nil {
			missing = append(missing, slug)
		}
	}
	if len(missing) > 0 && !ignoreUnresolved {
		return nil, errutil.NotFound("Specified roles '%s' was not found in the %s", strings.Join(missing, ","), ownerLabel(owner))
	}

	resolved := make([]ResolvedRole, 0, len(slugs))
	for _, slug := range slugs {
		if slices.Contains(builtInSlugs, slug) {
			resolved = append(resolved, ResolvedRole{Slug: slug, Grant: models.RestoreGrant(slug, nil)})
		} else if role := bySlug[slug]; role != nil {
			resolved = append(resolved, ResolvedRole{Slug: slug, Grant: role.Grant(), Role: role})
		}
	}
	return resolved, nil
}

// RoleCountCap lets the owner refuse a new role once its plan's limit is reached. Exactly one of
// RootOrgID (count the org tree's org roles) and ProjectID (count the project's roles) is set.
type RoleCountCap struct {
	RootOrgID    uuid.UUID
	ProjectID    string
	AssertWithin func(used int) error
}

type CreateRoleInput struct {
	Owner       models.RoleOwner
	Name        string
	Slug        string
	Description *string
	Rules       []casl.Rule
	CountCap    *RoleCountCap
}

func (s *Roles) Create(ctx context.Context, in CreateRoleInput) (*models.Role, error) {
	if limit := in.CountCap; limit != nil {
		var used int
		var err error
		if limit.ProjectID != "" {
			used, err = s.store.CountProjectRoles(ctx, limit.ProjectID, pgtx.Primary)
		} else {
			used, err = s.store.CountOrgRolesInOrgTree(ctx, limit.RootOrgID, pgtx.Primary)
		}
		if err != nil {
			return nil, err
		}
		if err := limit.AssertWithin(used); err != nil {
			return nil, err
		}
	}
	holder, err := s.store.FindBySlug(ctx, in.Owner, in.Slug)
	if err != nil {
		return nil, err
	}
	if holder != nil {
		return nil, slugTaken(in.Slug)
	}
	role, err := models.NewRole(models.NewRoleInput{
		Owner: in.Owner, Name: in.Name, Slug: in.Slug, Description: in.Description, Rules: in.Rules,
	}, time.Now())
	if err != nil {
		return nil, err
	}
	return s.store.Insert(ctx, role)
}

func slugTaken(slug string) error { return errutil.BadRequest("Role with %s already exists", slug) }

func roleNotFound(roleID uuid.UUID) error { return errutil.NotFound("Role with %s not found", roleID) }

func (s *Roles) Update(ctx context.Context, owner models.RoleOwner, roleID uuid.UUID, changes models.RoleChanges) (*models.Role, error) {
	// From the primary: Save writes back every field, so a lagging replica's copy would undo a change
	// just made.
	role, err := s.store.FindByID(ctx, owner, roleID, pgtx.Primary)
	if err != nil {
		return nil, err
	}
	if role == nil {
		return nil, roleNotFound(roleID)
	}
	if changes.Slug != nil && *changes.Slug != "" {
		holder, err := s.store.FindBySlug(ctx, owner, *changes.Slug)
		if err != nil {
			return nil, err
		}
		if holder != nil && holder.ID() != role.ID() {
			return nil, slugTaken(*changes.Slug)
		}
	}
	if err := role.Change(changes); err != nil {
		return nil, err
	}
	return s.store.Save(ctx, role)
}

// Delete refuses a role still assigned to a membership and returns the role as it was.
func (s *Roles) Delete(ctx context.Context, owner models.RoleOwner, roleID uuid.UUID) (*models.Role, error) {
	role, err := s.store.FindByID(ctx, owner, roleID, pgtx.Replica)
	if err != nil {
		return nil, err
	}
	if role == nil {
		return nil, roleNotFound(roleID)
	}
	assignments, err := s.store.CountAssignments(ctx, roleID)
	if err != nil {
		return nil, err
	}
	if assignments > 0 {
		plural := ""
		if assignments > 1 {
			plural = "s"
		}
		return nil, errutil.BadRequest(
			"Role is assigned to %d identity membership%s. Re-assign membership role%s to delete this role.", assignments, plural, plural)
	}
	if err := s.store.Delete(ctx, role); err != nil {
		return nil, err
	}
	return role, nil
}

func (s *Roles) List(ctx context.Context, owner models.RoleOwner) ([]*models.Role, error) {
	return s.store.ListByOwner(ctx, owner)
}

func (s *Roles) ListProjectRoles(ctx context.Context, projectIDs []string) ([]*models.Role, error) {
	return s.store.ListByProjects(ctx, projectIDs)
}

func (s *Roles) FindByID(ctx context.Context, owner models.RoleOwner, roleID uuid.UUID) (*models.Role, error) {
	return s.store.FindByID(ctx, owner, roleID, pgtx.Replica)
}

func (s *Roles) FindBySlug(ctx context.Context, owner models.RoleOwner, slug string) (*models.Role, error) {
	return s.store.FindBySlug(ctx, owner, slug)
}

// FindProjectRole finds by id alone: the caller checks the actor may read that project.
func (s *Roles) FindProjectRole(ctx context.Context, roleID uuid.UUID) (*models.Role, error) {
	return s.store.FindProjectRole(ctx, roleID)
}
