// Package service serves the Certificate Manager access pages. Certificate Manager only offers the built-in
// admin and member project roles, described in Certificate Manager terms; membership itself is the project's.
package service

import (
	"context"
	"log/slog"

	pmservice "github.com/infisical/api/internal/domain/platform/projectmanagement/service"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
)

const customRoleError = "Certificate Manager does not support custom roles. Use the built-in Admin or Member role."

var roleDescriptions = map[string]string{
	"admin":  "Full administrative access over Certificate Manager",
	"member": "Access scoped to the Applications and Code Signers they've been added to",
}

type Roles interface {
	ListProjectRoles(ctx context.Context, actor *auth.Identity, projectID string) ([]pmservice.ListedRole, error)
	GetProjectRoleBySlug(ctx context.Context, actor *auth.Identity, projectID, slug string) (pmservice.ListedRole, error)
}

type Deps struct {
	Roles Roles
}

type Service struct {
	logger *slog.Logger
	deps   *Deps
}

func New(_ context.Context, logger *slog.Logger, deps *Deps) *Service {
	return &Service{logger: logger, deps: deps}
}

func describe(role pmservice.ListedRole) pmservice.ListedRole {
	if description, ok := roleDescriptions[role.Slug]; ok {
		role.Description = &description
	}
	return role
}

// ListRoles returns only the built-in roles Certificate Manager offers.
func (s *Service) ListRoles(ctx context.Context, actor *auth.Identity, projectID string) ([]pmservice.ListedRole, error) {
	roles, err := s.deps.Roles.ListProjectRoles(ctx, actor, projectID)
	if err != nil {
		return nil, err
	}
	out := make([]pmservice.ListedRole, 0, len(roles))
	for _, role := range roles {
		if _, offered := roleDescriptions[role.Slug]; offered {
			out = append(out, describe(role))
		}
	}
	return out, nil
}

func (s *Service) RoleBySlug(ctx context.Context, actor *auth.Identity, projectID, slug string) (pmservice.ListedRole, error) {
	role, err := s.deps.Roles.GetProjectRoleBySlug(ctx, actor, projectID, slug)
	if err != nil {
		return pmservice.ListedRole{}, err
	}
	return describe(role), nil
}

// RejectCustomRole answers every custom-role write.
func (s *Service) RejectCustomRole() error {
	return errutil.BadRequest(customRoleError)
}
