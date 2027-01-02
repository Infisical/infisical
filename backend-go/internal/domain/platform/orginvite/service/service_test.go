package service_test

import (
	"context"
	"log/slog"
	"net/url"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/stretchr/testify/require"

	ac "github.com/infisical/api/internal/domain/platform/accesscontrol/models"
	license "github.com/infisical/api/internal/domain/platform/license/models"
	org "github.com/infisical/api/internal/domain/platform/organizations/models"
	perm "github.com/infisical/api/internal/domain/platform/organizations/orgpermission"
	"github.com/infisical/api/internal/domain/platform/orginvite/models"
	"github.com/infisical/api/internal/domain/platform/orginvite/service"
	"github.com/infisical/api/internal/domain/platform/orginvite/store"
	fixtures "github.com/infisical/api/internal/domain/platform/orginvite/testing"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/crypto/fips"
	"github.com/infisical/api/internal/platform/permission/casl"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

type dependencies struct{}

func (dependencies) FindAnyOrganization(_ context.Context, id uuid.UUID) (*org.Organization, error) {
	return org.Restore(org.Record{ID: id, Name: "Test Org"}), nil
}
func (dependencies) EmailLoginEnabled(context.Context) (bool, error) { return true, nil }
func (dependencies) SSOSettings(context.Context, uuid.UUID) (enforced, adminBypass bool, err error) {
	return false, false, nil
}
func (dependencies) Projects(context.Context, uuid.UUID, []string) ([]models.Project, error) {
	return nil, nil
}
func (dependencies) GetOrgPermission(context.Context, *auth.Identity, uuid.UUID, perm.ActionScope) (*perm.Permission, error) {
	return &perm.Permission{ActorPermission: casl.NewActorPermission(casl.MustAbility([]casl.Rule{
		{Action: casl.StringList{"manage"}, Subject: casl.StringList{"all"}},
	}), false)}, nil
}
func (dependencies) BoundedRolePermissions(context.Context, uuid.UUID, []string) ([]perm.RolePermission, error) {
	return nil, nil
}
func (dependencies) GrantPermissions(context.Context, ac.Actor, string, uuid.UUID) ([]*casl.Ability, error) {
	return nil, nil
}
func (dependencies) GetPlan(context.Context, string) *license.Plan { return &license.Plan{} }
func (dependencies) GetSeatUsage(context.Context, string) (license.SeatUsage, error) {
	return license.SeatUsage{}, nil
}
func TestInviteResendAndVerify(t *testing.T) {
	fips.SetForTest(false)
	t.Cleanup(fips.ResetForTest)
	ctx := t.Context()
	f := fixtures.NewFakeStore()
	dep := dependencies{}
	svc := service.New(ctx, slog.New(slog.DiscardHandler), &service.Deps{
		Store: f, Tx: pgtx.NewInMemoryRunner[store.Store](f, f.Snapshot), Organizations: dep, Policy: dep,
		Permissions: dep, Plans: dep, AuthSecret: "test-signup-key", SignupLifetime: time.Minute, SaltRounds: 4,
	})
	actor := &auth.Identity{OrgID: uuid.New(), ActorID: uuid.New()}
	const email = "test@example.org"
	result, err := svc.Invite(ctx, actor, []string{email}, perm.RoleMember, nil, false)
	require.NoError(t, err)
	require.Len(t, *result.Links, 1)
	u, err := f.FindUser(ctx, email)
	require.NoError(t, err)
	m, err := f.FindMembership(ctx, actor.OrgID, u.ID)
	require.NoError(t, err)
	l, err := svc.Resend(ctx, actor, m.ID().String())
	require.NoError(t, err)
	parsed, err := url.Parse(l.URL)
	require.NoError(t, err)
	code := parsed.Query().Get("token")
	require.NotEmpty(t, code)
	_, _, err = svc.Verify(ctx, email, actor.OrgID.String(), "invalid")
	require.ErrorContains(t, err, "Invalid token")
	require.False(t, f.Verified(u.ID))
	name, token, err := svc.Verify(ctx, email, actor.OrgID.String(), code)
	require.NoError(t, err)
	require.Equal(t, "Test Org", name)
	require.NotEmpty(t, token)
	require.True(t, f.Verified(u.ID))
	_, _, err = svc.Verify(ctx, email, actor.OrgID.String(), code)
	require.ErrorContains(t, err, "Invalid token")
	skipped, err := svc.Invite(ctx, actor, []string{email}, perm.RoleMember, nil, false)
	require.NoError(t, err)
	require.Nil(t, skipped.Links)
}
