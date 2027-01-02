package projectmanagementtest

import (
	"context"
	"log/slog"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/stretchr/testify/require"

	ac "github.com/infisical/api/internal/domain/platform/accesscontrol/models"
	accessservice "github.com/infisical/api/internal/domain/platform/accesscontrol/service"
	acfake "github.com/infisical/api/internal/domain/platform/accesscontrol/testing"
	license "github.com/infisical/api/internal/domain/platform/license/models"
	"github.com/infisical/api/internal/domain/platform/projectmanagement/service"
	"github.com/infisical/api/internal/domain/platform/projects/models"
	projectservice "github.com/infisical/api/internal/domain/platform/projects/service"
	projectstest "github.com/infisical/api/internal/domain/platform/projects/testing"
	"github.com/infisical/api/internal/platform/auth"
)

type RoleFixture struct {
	*projectservice.Service
	Management     *service.Service
	Roles          *accessservice.Roles
	Store          *acfake.FakeRoles
	Project        *models.Project
	Actor          *auth.Identity
	MembershipRole string
	DefaultRole    string
	RBAC           bool
	Cap            *int
}

func NewRoleFixture(t *testing.T) *RoleFixture {
	t.Helper()
	logger := slog.New(slog.DiscardHandler)
	actor := &auth.Identity{ActorID: uuid.New(), Actor: auth.ActorTypeUser, OrgID: uuid.New()}
	projects := projectstest.NewFakeStore()
	project, err := projects.Insert(t.Context(), models.New(models.NewInput{
		OrgID: actor.OrgID, Name: "Test Project", Slug: "test-project", Type: models.TypeSecretManager,
	}, time.Now()))
	require.NoError(t, err)
	f := &RoleFixture{Actor: actor, Project: project, Store: acfake.NewFakeRoles(), MembershipRole: "admin", RBAC: true}
	f.Roles = accessservice.NewRoles(f.Store)
	f.Service = projectservice.New(t.Context(), logger, &projectservice.Deps{Store: projects})
	f.Management = service.New(t.Context(), logger, &service.Deps{
		Projects: f.Service, ProjectPermissions: f,
		RoleRoutes: &service.RoleRouteDeps{ResolveRoles: func() service.CustomRoleAccess { return f.Roles }, Projects: f, Plan: f},
	})
	return f
}

func (f *RoleFixture) ProjectGrants(_ context.Context, actor ac.Actor, orgID uuid.UUID, projectID string) (ac.ActorGrants, error) {
	if f.MembershipRole == "" {
		return ac.ActorGrants{}, nil
	}
	return ac.RestoreActorGrants([]ac.HeldMembership{ac.RestoreHeldMembership(ac.HeldMembershipRecord{
		ID: uuid.New(), Scope: ac.ProjectScope(orgID, projectID), Actor: actor, IsActive: true,
		Roles: []ac.RoleAssignmentRecord{{Role: f.MembershipRole}},
	})}, nil, nil, ""), nil
}

func (*RoleFixture) FolderGrants(context.Context, ac.Actor, string) ([]service.FolderGrant, error) {
	return nil, nil
}

func (f *RoleFixture) DefaultRoleOnPrimary(context.Context, string) (string, error) {
	return f.DefaultRole, nil
}

func (f *RoleFixture) Plan(context.Context, uuid.UUID) *license.Plan {
	features := map[string]any{"rbac": f.RBAC}
	if f.Cap != nil {
		features[string(license.LimitPlatformProjectRolesPerProject)] = *f.Cap
	}
	p, err := license.RestorePlan(features)
	if err != nil {
		panic(err)
	}
	return p
}

func (f *RoleFixture) ResourceLimits(ctx context.Context, orgID uuid.UUID) license.ResourceLimits {
	return license.ResourceLimitsFromPlan(f.Plan(ctx, orgID))
}
