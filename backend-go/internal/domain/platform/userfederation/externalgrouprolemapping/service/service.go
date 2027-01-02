// Package service holds the rules for reading and replacing an org's group to org role mappings.
// Spec: backend/src/domains/platform/user-federation/ce/services/external-group-role-mappings/service.ts.
package service

import (
	"context"
	"log/slog"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/platform/userfederation/externalgrouprolemapping/models"
	"github.com/infisical/api/internal/domain/platform/userfederation/externalgrouprolemapping/store"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

// Action is an org permission action on the SCIM subject.
type Action string

const (
	ActionRead Action = "read"
	ActionEdit Action = "edit"
)

// BoundaryCheck asks whether the actor may grant or take away an org role; Message opens the
// refusal when the role holds privileges the actor lacks.
type BoundaryCheck struct {
	RoleSlug string
	Message  string
}

// Permission is what this service needs from the org permission engine.
type Permission interface {
	// AssertScim returns a Forbidden error unless the actor's org is a root org that grants the
	// actor action on SCIM.
	AssertScim(ctx context.Context, actor *auth.Identity, action Action) error
	// AssertGrantBounds refuses when a checked role holds privileges the actor may not grant
	// (member grant-privileges boundary).
	AssertGrantBounds(ctx context.Context, actor *auth.Identity, checks []BoundaryCheck) error
}

type License interface {
	HasRBAC(ctx context.Context, orgID uuid.UUID) (bool, error)
}

// CustomRole is an org's custom role.
type CustomRole struct {
	ID   uuid.UUID
	Slug string
}

type Roles interface {
	ListCustomRoles(ctx context.Context, orgID uuid.UUID) ([]CustomRole, error)
}

type Deps struct {
	Store      store.Store
	Runner     pgtx.Runner[store.Store]
	Permission Permission
	License    License
	Roles      Roles
}

type Service struct {
	logger *slog.Logger
	deps   *Deps
}

func New(_ context.Context, logger *slog.Logger, deps *Deps) *Service {
	return &Service{logger: logger.With(slog.String("service", "external-group-role-mappings")), deps: deps}
}

func (s *Service) List(ctx context.Context, actor *auth.Identity) ([]models.Row, error) {
	if err := s.deps.Permission.AssertScim(ctx, actor, ActionRead); err != nil {
		return nil, err
	}
	mappings, err := s.deps.Store.FindByOrgID(ctx, actor.OrgID, pgtx.Replica)
	if err != nil {
		return nil, err
	}
	return mappings.Rows(), nil
}

// IsRoleMapped is for the org role delete, which has already checked the actor. It reads the
// primary so a mapping saved just before the delete still blocks it.
func (s *Service) IsRoleMapped(ctx context.Context, orgID, roleID uuid.UUID) (bool, error) {
	mappings, err := s.deps.Store.FindByOrgID(ctx, orgID, pgtx.Primary)
	if err != nil {
		return false, err
	}
	return mappings.IsRoleMapped(roleID), nil
}

// Request maps a group to a role by the role's slug.
type Request struct {
	GroupName string
	RoleSlug  string
}

// Replace makes requested the org's whole set and returns the mappings it updated or inserted.
func (s *Service) Replace(ctx context.Context, actor *auth.Identity, requested []Request) ([]models.Row, error) {
	orgID := actor.OrgID
	if err := s.deps.Permission.AssertScim(ctx, actor, ActionEdit); err != nil {
		return nil, err
	}

	// Checked on the request as given, before any role lookup, so a duplicate is reported ahead of a missing role.
	asGiven := make([]models.Mapping, len(requested))
	requestsCustomRole := false
	slugOf := map[string]string{}
	for i, r := range requested {
		asGiven[i] = models.Mapping{GroupName: r.GroupName, Role: r.RoleSlug}
		requestsCustomRole = requestsCustomRole || !models.IsBuiltInRole(r.RoleSlug)
		slugOf[r.GroupName] = r.RoleSlug
	}
	now := time.Now()
	if _, err := models.New(orgID, asGiven, now); err != nil {
		return nil, err
	}

	if requestsCustomRole {
		hasRBAC, err := s.deps.License.HasRBAC(ctx, orgID)
		if err != nil {
			return nil, err
		}
		if !hasRBAC {
			return nil, errutil.BadRequest("Failed to set group organization role mapping due to plan RBAC restriction. Upgrade plan to set custom role mapping.")
		}
	}

	current, err := s.deps.Store.FindByOrgID(ctx, orgID, pgtx.Primary)
	if err != nil {
		return nil, err
	}
	needsCustomRoles := requestsCustomRole
	for _, m := range current.Mappings() {
		needsCustomRoles = needsCustomRoles || m.Role == models.RoleCustom
	}
	roleBySlug, slugByRoleID := map[string]CustomRole{}, map[uuid.UUID]string{}
	if needsCustomRoles {
		roles, err := s.deps.Roles.ListCustomRoles(ctx, orgID)
		if err != nil {
			return nil, err
		}
		for _, role := range roles {
			roleBySlug[role.Slug], slugByRoleID[role.ID] = role, role.Slug
		}
	}

	resolved := make([]models.Mapping, len(requested))
	for i, r := range requested {
		if models.IsBuiltInRole(r.RoleSlug) {
			resolved[i] = models.Mapping{GroupName: r.GroupName, Role: r.RoleSlug}
			continue
		}
		role, ok := roleBySlug[r.RoleSlug]
		if !ok {
			return nil, errutil.NotFound("Custom role %s not found.", r.RoleSlug)
		}
		resolved[i] = models.Mapping{GroupName: r.GroupName, Role: models.RoleCustom, RoleID: &role.ID}
	}
	next, err := models.New(orgID, resolved, now)
	if err != nil {
		return nil, err
	}

	granted, replaced := current.ChangesTo(next)
	var checks []BoundaryCheck
	for _, m := range replaced {
		roleSlug := m.Role
		if m.Role == models.RoleCustom {
			// A mapping whose custom role no longer resolves grants nothing, so there is no boundary to hold.
			roleSlug = ""
			if m.RoleID != nil {
				roleSlug = slugByRoleID[*m.RoleID]
			}
		}
		if roleSlug != "" {
			checks = append(checks, BoundaryCheck{
				RoleSlug: roleSlug,
				Message:  "Failed to change the role mapping for group '" + m.GroupName + "', which maps to role '" + roleSlug + "'",
			})
		}
	}
	for _, m := range granted {
		if roleSlug := slugOf[m.GroupName]; roleSlug != models.RoleNoAccess {
			checks = append(checks, BoundaryCheck{RoleSlug: roleSlug, Message: "Failed to map group '" + m.GroupName + "' to role '" + roleSlug + "'"})
		}
	}
	if len(checks) > 0 {
		if err := s.deps.Permission.AssertGrantBounds(ctx, actor, checks); err != nil {
			return nil, err
		}
	}

	var saved *models.Mappings
	err = s.deps.Runner.Run(ctx, func(ctx context.Context, stores store.Store, _ *pgtx.Tx) error {
		if err := stores.LockOrgMappings(ctx, orgID); err != nil {
			return err
		}
		latest, err := stores.FindByOrgID(ctx, orgID, pgtx.Primary)
		if err != nil {
			return err
		}
		if err := latest.AssertUnchangedSince(current.Mappings()); err != nil {
			return err
		}
		saved, err = stores.Replace(ctx, latest, next)
		return err
	})
	if err != nil {
		return nil, err
	}
	return saved.Rows(), nil
}
