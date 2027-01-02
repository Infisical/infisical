package service

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"time"

	"github.com/google/uuid"

	ac "github.com/infisical/api/internal/domain/platform/accesscontrol/models"
	accessservice "github.com/infisical/api/internal/domain/platform/accesscontrol/service"
	license "github.com/infisical/api/internal/domain/platform/license/models"
	"github.com/infisical/api/internal/domain/platform/projects/models"
	auditlog "github.com/infisical/api/internal/platform/audit"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/permission/casl"
)

type CustomRoleReader interface {
	List(context.Context, ac.RoleOwner) ([]*ac.Role, error)
	FindBySlug(context.Context, ac.RoleOwner, string) (*ac.Role, error)
	FindProjectRole(context.Context, uuid.UUID) (*ac.Role, error)
}

type CustomRoleWriter interface {
	Create(context.Context, accessservice.CreateRoleInput) (*ac.Role, error)
	Update(context.Context, ac.RoleOwner, uuid.UUID, ac.RoleChanges) (*ac.Role, error)
	Delete(context.Context, ac.RoleOwner, uuid.UUID) (*ac.Role, error)
}

type RoleProjects interface {
	GetProjectBySlug(context.Context, uuid.UUID, string) (*models.Project, error)
	DefaultRoleOnPrimary(context.Context, string) (string, error)
}

type RolePlan interface {
	Plan(context.Context, uuid.UUID) *license.Plan
	ResourceLimits(context.Context, uuid.UUID) license.ResourceLimits
}

type RoleRouteDeps struct {
	ResolveRoles func() CustomRoleAccess
	Projects     RoleProjects
	Plan         RolePlan
}

type CustomRoleAccess interface {
	CustomRoleReader
	CustomRoleWriter
}

func (s *Service) assertRoleAction(ctx context.Context, actor *auth.Identity, projectID, action string) error {
	p, holder, grants, err := s.loadProjectGrants(ctx, actor, projectID)
	if err != nil {
		return err
	}
	rules, err := projectRules(p.Type(), grants.Active(time.Now()))
	if err != nil {
		return err
	}
	rules, err = interpolateProjectRules(ctx, actor, holder, &grants, rules)
	if err != nil {
		return err
	}
	ability, err := casl.NewAbility(rules)
	if err != nil {
		return err
	}
	if err := ability.Assert(action, "role", nil); err != nil {
		var refusal *errutil.Error
		if errors.As(err, &refusal) {
			return auditlog.Denied(refusal, auditlog.Denial{Action: action, Subject: "role"})
		}
		return err
	}
	return nil
}

func IsBuiltInRoleSlug(slug string) bool {
	switch slug {
	case "admin", "member", "custom", "viewer", "no-access", "cryptographic-operator", "iac-operator", "iac-planner":
		return true
	}
	return false
}

func (s *Service) ResolveRoleProjectSlug(ctx context.Context, actor *auth.Identity, slug string) (string, error) {
	p, err := s.deps.RoleRoutes.Projects.GetProjectBySlug(ctx, actor.OrgID, slug)
	if err != nil {
		return "", err
	}
	return p.ID(), nil
}

func (s *Service) roleBuiltIns(ctx context.Context, projectID string) ([]ListedRole, error) {
	p, err := s.deps.Projects.FindProject(ctx, projectID)
	if err != nil {
		return nil, err
	}
	if p == nil {
		return nil, errutil.BadRequest("Project not found")
	}
	return builtInRoles(p, time.Now())
}

func customRoleView(role *ac.Role) (ListedRole, error) {
	if role == nil {
		return ListedRole{}, errutil.InternalServer("Missing role")
	}
	record := role.Record()
	rules, err := role.Rules()
	if err != nil {
		return ListedRole{}, err
	}
	permissions, err := json.Marshal(rules)
	return ListedRole{ID: record.ID, ProjectID: record.Owner.ProjectID, Name: record.Name,
		Slug: record.Slug, Description: record.Description, CreatedAt: record.CreatedAt,
		UpdatedAt: record.UpdatedAt, Permissions: permissions}, err
}

func (s *Service) ListProjectRoles(ctx context.Context, actor *auth.Identity, projectID string) ([]ListedRole, error) {
	d := s.deps.RoleRoutes
	if err := s.assertRoleAction(ctx, actor, projectID, "read"); err != nil {
		return nil, err
	}
	out, err := s.roleBuiltIns(ctx, projectID)
	if err != nil {
		return nil, err
	}
	custom, err := d.ResolveRoles().List(ctx, ac.ProjectRoles(projectID))
	if err != nil {
		return nil, err
	}
	for _, role := range custom {
		rec := role.Record()
		out = append(out, ListedRole{ID: rec.ID, ProjectID: projectID, Name: rec.Name, Slug: rec.Slug,
			Description: rec.Description, CreatedAt: rec.CreatedAt, UpdatedAt: rec.UpdatedAt})
	}
	return out, nil
}

func (s *Service) GetProjectRoleBySlug(ctx context.Context, actor *auth.Identity, projectID, slug string) (ListedRole, error) {
	d := s.deps.RoleRoutes
	if err := s.assertRoleAction(ctx, actor, projectID, "read"); err != nil {
		return ListedRole{}, err
	}
	if IsBuiltInRoleSlug(slug) {
		builtIns, err := s.roleBuiltIns(ctx, projectID)
		if err != nil {
			return ListedRole{}, err
		}
		for _, role := range builtIns {
			if role.Slug == slug {
				return role, nil
			}
		}
		return ListedRole{}, errutil.BadRequest("Role with slug %s not found", slug)
	}
	role, err := d.ResolveRoles().FindBySlug(ctx, ac.ProjectRoles(projectID), slug)
	if err != nil {
		return ListedRole{}, err
	}
	if role == nil {
		return ListedRole{}, errutil.NotFound("Role with slug %s not found", slug)
	}
	return customRoleView(role)
}

func (s *Service) GetProjectRoleByID(ctx context.Context, actor *auth.Identity, id uuid.UUID) (ListedRole, error) {
	d := s.deps.RoleRoutes
	notFound := errutil.NotFound("Role with id %s not found", id)
	role, err := d.ResolveRoles().FindProjectRole(ctx, id)
	if err != nil {
		return ListedRole{}, err
	}
	if role == nil || !role.Owner().IsProject() {
		return ListedRole{}, notFound
	}
	p, err := s.deps.Projects.FindProject(ctx, role.Owner().ProjectID)
	if err != nil {
		return ListedRole{}, err
	}
	if p == nil || p.OrgID() != actor.OrgID {
		return ListedRole{}, notFound
	}
	if err := s.assertRoleAction(ctx, actor, p.ID(), "read"); err != nil {
		return ListedRole{}, err
	}
	return customRoleView(role)
}

type CreateProjectRoleInput struct {
	Name, Slug  string
	Description *string
	Rules       []casl.Rule
}

func (s *Service) CreateProjectRole(ctx context.Context, actor *auth.Identity, projectID string, input CreateProjectRoleInput) (ListedRole, error) {
	d := s.deps.RoleRoutes
	if err := s.assertRoleAction(ctx, actor, projectID, "create"); err != nil {
		return ListedRole{}, err
	}
	if !d.Plan.Plan(ctx, actor.OrgID).Has(license.FeatureRbac) {
		return ListedRole{}, errutil.BadRequest("Failed to create custom role due to plan RBAC restriction. Upgrade to Infisical Enterprise plan to create custom roles.")
	}
	in := accessservice.CreateRoleInput{Owner: ac.ProjectRoles(projectID), Name: input.Name, Slug: input.Slug,
		Description: input.Description, Rules: input.Rules}
	limits := d.Plan.ResourceLimits(ctx, actor.OrgID)
	if limits.Max(license.ResourceProjectRolesPerProject) != nil {
		in.CountCap = &accessservice.RoleCountCap{ProjectID: projectID, AssertWithin: func(used int) error {
			return limits.AssertWithin(license.ResourceProjectRolesPerProject, used, 1, func(maximum int) string {
				return fmt.Sprintf("This project already has the maximum of %d custom roles. Delete roles you no longer use before creating another.", maximum)
			})
		}}
	}
	role, err := d.ResolveRoles().Create(ctx, in)
	if err != nil {
		return ListedRole{}, err
	}
	return customRoleView(role)
}

func (s *Service) UpdateProjectRole(ctx context.Context, actor *auth.Identity, projectID, roleID string, changes ac.RoleChanges) (ListedRole, error) {
	d := s.deps.RoleRoutes
	if err := s.assertRoleAction(ctx, actor, projectID, "edit"); err != nil {
		return ListedRole{}, err
	}
	if !d.Plan.Plan(ctx, actor.OrgID).Has(license.FeatureRbac) {
		return ListedRole{}, errutil.BadRequest("Failed to update custom role due to plan RBAC restriction. Upgrade to Infisical Enterprise plan to update custom roles.")
	}
	id, err := uuid.Parse(roleID)
	if err != nil {
		return ListedRole{}, errutil.DatabaseErr("FindRoleById").WithName("FindRoleById").WithErr(err)
	}
	role, err := d.ResolveRoles().Update(ctx, ac.ProjectRoles(projectID), id, changes)
	if err != nil {
		return ListedRole{}, err
	}
	return customRoleView(role)
}

func (s *Service) DeleteProjectRole(ctx context.Context, actor *auth.Identity, projectID, roleID string) (ListedRole, error) {
	d := s.deps.RoleRoutes
	if err := s.assertRoleAction(ctx, actor, projectID, "delete"); err != nil {
		return ListedRole{}, err
	}
	defaultRole, err := d.Projects.DefaultRoleOnPrimary(ctx, projectID)
	if err != nil {
		return ListedRole{}, err
	}
	if defaultRole == roleID {
		return ListedRole{}, errutil.BadRequest("This role is the project's default role. Set a different default role before deleting it.")
	}
	id, err := uuid.Parse(roleID)
	if err != nil {
		return ListedRole{}, errutil.DatabaseErr("FindRoleById").WithName("FindRoleById").WithErr(err)
	}
	role, err := d.ResolveRoles().Delete(ctx, ac.ProjectRoles(projectID), id)
	if err != nil {
		return ListedRole{}, err
	}
	return customRoleView(role)
}
