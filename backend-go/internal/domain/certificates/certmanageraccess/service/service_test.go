package service_test

import (
	"context"
	"io"
	"log/slog"
	"testing"

	"github.com/stretchr/testify/require"

	"github.com/infisical/api/internal/domain/certificates/certmanageraccess/service"
	pmservice "github.com/infisical/api/internal/domain/platform/projectmanagement/service"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
)

type fakeRoles []pmservice.ListedRole

func (f fakeRoles) ListProjectRoles(context.Context, *auth.Identity, string) ([]pmservice.ListedRole, error) {
	return f, nil
}

func (f fakeRoles) GetProjectRoleBySlug(_ context.Context, _ *auth.Identity, _, slug string) (pmservice.ListedRole, error) {
	for _, r := range f {
		if r.Slug == slug {
			return r, nil
		}
	}
	return pmservice.ListedRole{}, errutil.NotFound("Project role with slug '%s' not found", slug)
}

func newService(roles fakeRoles) *service.Service {
	return service.New(context.Background(), slog.New(slog.NewTextHandler(io.Discard, nil)), &service.Deps{Roles: roles})
}

func TestListRolesOffersOnlyAdminAndMember(t *testing.T) {
	original := "Full administrative access to the project"
	svc := newService(fakeRoles{{Slug: "admin", Description: &original}, {Slug: "member"}, {Slug: "viewer"}, {Slug: "custom"}})
	roles, err := svc.ListRoles(t.Context(), &auth.Identity{}, "p")
	require.NoError(t, err)
	require.Len(t, roles, 2)
	require.Equal(t, "Full administrative access over Certificate Manager", *roles[0].Description)
	require.Equal(t, "Access scoped to the Applications and Code Signers they've been added to", *roles[1].Description)
}

func TestRoleBySlugKeepsOtherDescriptions(t *testing.T) {
	d := "mine"
	svc := newService(fakeRoles{{Slug: "custom", Description: &d}})
	role, err := svc.RoleBySlug(t.Context(), &auth.Identity{}, "p", "custom")
	require.NoError(t, err)
	require.Equal(t, "mine", *role.Description)
}

func TestRejectCustomRole(t *testing.T) {
	var e *errutil.Error
	require.ErrorAs(t, newService(nil).RejectCustomRole(), &e)
	require.Equal(t, 400, e.Status)
	require.Equal(t, "Certificate Manager does not support custom roles. Use the built-in Admin or Member role.", e.Message)
}
