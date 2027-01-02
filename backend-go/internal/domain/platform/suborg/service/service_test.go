package service_test

import (
	"context"
	"log/slog"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/stretchr/testify/require"

	access "github.com/infisical/api/internal/domain/platform/accesscontrol/models"
	license "github.com/infisical/api/internal/domain/platform/license/models"
	organizations "github.com/infisical/api/internal/domain/platform/organizations/models"
	"github.com/infisical/api/internal/domain/platform/organizations/orgpermission"
	"github.com/infisical/api/internal/domain/platform/suborg/models"
	"github.com/infisical/api/internal/domain/platform/suborg/service"
	"github.com/infisical/api/internal/domain/platform/suborg/store"
	suborgtest "github.com/infisical/api/internal/domain/platform/suborg/testing"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

type authorizationFixture struct {
	plan          *license.Plan
	permissionErr error
	found         *organizations.Organization
	used          int
	calls         []string
}

func (f *authorizationFixture) GetPlan(context.Context, string) *license.Plan {
	f.calls = append(f.calls, "plan")
	return f.plan
}
func (f *authorizationFixture) GetResourceLimits(context.Context, string) license.ResourceLimits {
	return license.ResourceLimitsFromPlan(f.plan)
}
func (f *authorizationFixture) FindSubOrganization(context.Context, uuid.UUID, uuid.UUID) (*organizations.Organization, error) {
	f.calls = append(f.calls, "lookup")
	return f.found, nil
}
func (*authorizationFixture) FindSubOrganizationBySlug(context.Context, uuid.UUID, string) (*organizations.Organization, error) {
	return nil, nil
}
func (f *authorizationFixture) CountSubOrganizations(_ context.Context, root uuid.UUID) (int, error) {
	f.calls = append(f.calls, "count:"+root.String())
	return f.used, nil
}
func (f *authorizationFixture) GetOrgPermission(_ context.Context, _ *auth.Identity, id uuid.UUID, scope orgpermission.ActionScope) (*orgpermission.Permission, error) {
	f.calls = append(f.calls, string(scope)+":"+id.String())
	if f.permissionErr != nil {
		return nil, f.permissionErr
	}
	m := access.RestoreHeldMembership(access.HeldMembershipRecord{IsActive: true, Scope: access.OrgScope(id),
		Roles: []access.RoleAssignmentRecord{{Role: orgpermission.RoleAdmin}}})
	return orgpermission.FromGrants(access.RestoreActorGrants([]access.HeldMembership{m}, nil, nil, ""), nil, false, true, time.Now())
}

func TestAuthorization_OrderingAndRootScope(t *testing.T) {
	plan, err := license.RestorePlan(map[string]any{})
	require.NoError(t, err)
	root := uuid.New()
	row := models.New("Existing org", "existing-org", root, root, time.Now())
	actor := &auth.Identity{Actor: auth.ActorTypeIdentity, ActorID: uuid.New(), OrgID: row.ID, RootOrgID: root}
	fake := suborgtest.NewFakeStore()
	require.NoError(t, fake.Create(t.Context(), row))
	f := &authorizationFixture{plan: plan, permissionErr: errutil.Forbidden("permission denied")}
	svc := service.New(t.Context(), slog.New(slog.DiscardHandler), &service.Deps{
		Directory: f, License: f, Permission: f,
		Tx: pgtx.NewInMemoryRunner[store.Store](fake, fake.Snapshot),
	})
	name := "New sub-org"
	_, err = svc.Create(t.Context(), actor, models.Change{Name: &name})
	require.ErrorIs(t, err, f.permissionErr)
	require.Equal(t, []string{"parent-organization:" + row.ID.String()}, f.calls)

	f.calls = nil
	_, err = svc.Join(t.Context(), actor, row.ID)
	require.ErrorContains(t, err, "Sub-organization feature is not available.")
	require.Equal(t, []string{"plan"}, f.calls)

	f.calls = nil
	_, err = svc.Delete(t.Context(), actor, uuid.New())
	require.ErrorContains(t, err, "Sub-organization not found")
	require.Equal(t, []string{"lookup"}, f.calls)

	f.calls = nil
	f.found = organizations.Restore(organizations.Record{ID: row.ID, ParentOrgID: &root, RootOrgID: &root})
	_, err = svc.Delete(t.Context(), actor, row.ID)
	require.ErrorIs(t, err, f.permissionErr)
	require.Equal(t, []string{"lookup", "parent-organization:" + root.String()}, f.calls)
	require.Equal(t, row, fake.Find(row.ID))
}

func TestCreate_RefusesAnOrganizationAtThePlanCap(t *testing.T) {
	plan, err := license.RestorePlan(map[string]any{"subOrganization": true, "platformSubOrgsPerOrgLimit": 2})
	require.NoError(t, err)
	root := uuid.New()
	f := &authorizationFixture{plan: plan, used: 2}
	svc := service.New(t.Context(), slog.New(slog.DiscardHandler), &service.Deps{Directory: f, License: f, Permission: f})
	name := "Above cap"
	_, err = svc.Create(t.Context(), &auth.Identity{Actor: auth.ActorTypeUser, OrgID: root}, models.Change{Name: &name})
	require.ErrorContains(t, err, "Your organization already has the maximum of 2 sub-organizations")
	require.Equal(t, []string{"parent-organization:" + root.String(), "plan", "count:" + root.String()}, f.calls)
}
