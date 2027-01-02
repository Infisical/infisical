package service_test

import (
	"context"
	"io"
	"log/slog"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/stretchr/testify/require"

	accesscontrol "github.com/infisical/api/internal/domain/platform/accesscontrol/models"
	accesscontrolservice "github.com/infisical/api/internal/domain/platform/accesscontrol/service"
	accesscontroltest "github.com/infisical/api/internal/domain/platform/accesscontrol/testing"
	license "github.com/infisical/api/internal/domain/platform/license/models"
	"github.com/infisical/api/internal/domain/platform/organizations/models"
	"github.com/infisical/api/internal/domain/platform/organizations/orgpermission"
	"github.com/infisical/api/internal/domain/platform/organizations/service"
	"github.com/infisical/api/internal/domain/platform/organizations/store"
	organizationstest "github.com/infisical/api/internal/domain/platform/organizations/testing"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

type privilegeSystem struct{}

type lifecyclePlan struct{ plan *license.Plan }

type lifecycleDeletion struct {
	steps []string
}

func (d *lifecycleDeletion) PrepareReplacementSession(context.Context, *auth.Identity, string, string) (func(context.Context) (service.ReplacementSession, error), error) {
	d.steps = append(d.steps, "prepare")
	return func(context.Context) (service.ReplacementSession, error) {
		d.steps = append(d.steps, "issue")
		return service.ReplacementSession{AccessToken: "access", RefreshToken: "refresh"}, nil
	}, nil
}

func (d *lifecycleDeletion) CleanupOrganization(context.Context, uuid.UUID) error {
	d.steps = append(d.steps, "cleanup")
	return nil
}

func (d *lifecycleDeletion) OrganizationDeleted(_ context.Context, tx *pgtx.Tx, _ uuid.UUID, _ *uuid.UUID) error {
	d.steps = append(d.steps, "event")
	tx.AfterCommit(func(context.Context) {
		d.steps = append(d.steps, "commit")
	})
	return nil
}

func TestLifecycleDelete(t *testing.T) {
	ctx := context.Background()
	f := arrange()
	logger := slog.New(slog.NewTextHandler(io.Discard, nil))
	id := f.store.Add(organizationstest.Seed{Name: "To delete"})
	admin := f.member(id, id, orgpermission.RoleAdmin)
	deletion := &lifecycleDeletion{}
	svc := service.New(ctx, logger, &service.Deps{
		Store: f.store, DeletionEffects: deletion, DeletionSessions: deletion,
		Tx: pgtx.NewInMemoryRunner[store.Store](f.store, func() func() { return func() {} }),
		Permission: orgpermission.NewService(orgpermission.Deps{
			Grants:          accesscontrolservice.NewActorGrants(logger, accesscontrolservice.ActorGrantsDeps{Grants: f.grants}),
			Roles:           accesscontrolservice.NewRoles(accesscontroltest.NewFakeRoles()),
			PrivilegeSystem: privilegeSystem{},
		}),
	})
	view, session, err := svc.DeleteOrganization(ctx, admin, id, "Bearer value", "agent")
	require.NoError(t, err)
	require.Equal(t, id, view.ID)
	require.Equal(t, "access", session.AccessToken)
	require.Equal(t, "refresh", session.RefreshToken)
	require.Equal(t, []string{"prepare", "cleanup", "event", "commit", "issue"}, deletion.steps)
	missing, err := f.store.FindView(ctx, id, pgtx.Primary)
	require.NoError(t, err)
	require.Nil(t, missing)
}

func (p lifecyclePlan) GetPlan(context.Context, string) *license.Plan { return p.plan }

type lifecycleProvisioner struct {
	err     error
	created int
}

func (p *lifecycleProvisioner) CheckCreatorLimit(context.Context, *pgtx.Tx, uuid.UUID) error {
	return p.err
}
func (*lifecycleProvisioner) Provision(context.Context, *pgtx.Tx, uuid.UUID, uuid.UUID) error {
	return nil
}
func (p *lifecycleProvisioner) OrganizationCreated(context.Context, uuid.UUID) { p.created++ }

func TestLifecycleCreate(t *testing.T) {
	ctx := context.Background()
	fake := organizationstest.NewFakeStore()
	provisioner := &lifecycleProvisioner{}
	svc := service.New(ctx, slog.New(slog.NewTextHandler(io.Discard, nil)), &service.Deps{
		Store: fake, Provisioner: provisioner, IsCloud: true,
		Tx: pgtx.NewInMemoryRunner[store.Store](fake, func() func() { return func() {} }),
	})
	actor := &auth.Identity{Actor: auth.ActorTypeUser, ActorID: uuid.New()}
	created, err := svc.CreateOrganization(ctx, actor, "  My Organization  ")
	require.NoError(t, err)
	require.Equal(t, "My Organization", created.Name)
	require.Contains(t, created.Slug, "my-organization-")
	require.Equal(t, 1, provisioner.created)

	provisioner.err = errutil.Conflict("Creator limit")
	_, err = svc.CreateOrganization(ctx, actor, "Other org")
	require.ErrorIs(t, err, provisioner.err)
	_, err = svc.CreateOrganization(ctx, actor, "")
	require.ErrorContains(t, err, "Name must be at least 1 character")
	page, err := fake.ListRootOrganizations(ctx, models.RootOrganizationsQuery{Limit: 10})
	require.NoError(t, err)
	require.Len(t, page.Organizations, 1)
	require.Equal(t, created.ID, page.Organizations[0].ID)
	require.Equal(t, 1, provisioner.created)
}

func TestLifecycleSettingsAndDeleteRejections(t *testing.T) {
	ctx := context.Background()
	f := arrange()
	logger := slog.New(slog.NewTextHandler(io.Discard, nil))
	plan, err := license.RestorePlan(map[string]any{})
	require.NoError(t, err)
	svc := service.New(ctx, logger, &service.Deps{
		Store: f.store, Plans: lifecyclePlan{plan},
		Permission: orgpermission.NewService(orgpermission.Deps{
			Grants:          accesscontrolservice.NewActorGrants(logger, accesscontrolservice.ActorGrantsDeps{Grants: f.grants}),
			Roles:           accesscontrolservice.NewRoles(accesscontroltest.NewFakeRoles()),
			PrivilegeSystem: privilegeSystem{},
		}),
	})
	id := f.store.Add(organizationstest.Seed{Name: "Original"})
	admin := f.member(id, id, orgpermission.RoleAdmin)
	member := f.member(id, id, orgpermission.RoleMember)
	name := "  Updated  "
	updated, err := svc.UpdateSettings(ctx, admin, id, &models.SettingsPatch{Name: &name})
	require.NoError(t, err)
	require.Equal(t, "Updated", updated.Name)

	refuse := func() {
		t.Helper()
		got, err := f.store.FindView(ctx, id, pgtx.Primary)
		require.NoError(t, err)
		require.Equal(t, updated, got)
	}
	name = "Refused"
	_, err = svc.UpdateSettings(ctx, member, id, &models.SettingsPatch{Name: &name})
	require.Error(t, err)
	refuse()
	empty := ""
	_, err = svc.UpdateSettings(ctx, admin, id, &models.SettingsPatch{Name: &empty})
	require.ErrorContains(t, err, "Name must be at least 1 character")
	refuse()
	enforce := true
	_, err = svc.UpdateSettings(ctx, admin, id, &models.SettingsPatch{Name: &name, EnforceMfa: &enforce})
	require.ErrorContains(t, err, "Failed to enforce user MFA due to plan restriction")
	refuse()
	_, _, err = svc.DeleteOrganization(ctx, member, id, "Bearer value", "agent")
	require.ErrorContains(t, err, "Insufficient privileges")
	refuse()
	_, _, err = svc.DeleteOrganization(ctx, admin, id, "Bearer value", "agent")
	require.ErrorContains(t, err, "Organization deletion requires session issuance and deletion cleanup")
	refuse()
}

func TestListMfaEnforcingOrgs(t *testing.T) {
	f := arrange()
	ctx := context.Background()
	user := uuid.New()
	root := f.store.Add(organizationstest.Seed{Name: "root", EnforceMfa: true})
	sub := f.store.Add(organizationstest.Seed{Name: "sub", RootOrgID: root})
	inactive := f.store.Add(organizationstest.Seed{Name: "inactive", EnforceMfa: true})
	invited := f.store.Add(organizationstest.Seed{Name: "invited", EnforceMfa: true})
	group := uuid.New()
	invitedStatus := accesscontrol.OrgMembershipInvited
	f.memberships.byUser[user] = []service.Membership{
		{OrgID: sub, IsActive: true, ViaGroupID: &group},
		{OrgID: root, IsActive: true},
		{OrgID: inactive},
		{OrgID: invited, IsActive: true, Status: &invitedStatus},
	}
	settings, err := f.service.ListMfaEnforcingOrgs(ctx, user)
	require.NoError(t, err)
	require.Len(t, settings, 1)
	require.Equal(t, root, settings[0].ID)
	none, err := f.service.ListMfaEnforcingOrgs(ctx, uuid.New())
	require.NoError(t, err)
	require.Empty(t, none)
}

func TestGetUserTokenExpiration(t *testing.T) {
	f := arrange()
	ctx := context.Background()
	root := f.store.Add(organizationstest.Seed{Name: "root", UserTokenExpiration: "30d"})
	sub := f.store.Add(organizationstest.Seed{Name: "sub", RootOrgID: root})
	for id, want := range map[uuid.UUID]string{root: "30d", sub: "90d", uuid.New(): "90d"} {
		expiration, err := f.service.GetUserTokenExpiration(ctx, id)
		require.NoError(t, err)
		require.Equal(t, want, expiration)
	}
}

func TestListSubOrganizations_AccessibleTo(t *testing.T) {
	f := arrange()
	ctx := context.Background()
	root := f.store.Add(organizationstest.Seed{Name: "root"})
	direct := f.store.Add(organizationstest.Seed{Name: "direct", RootOrgID: root})
	viaGroup := f.store.Add(organizationstest.Seed{Name: "group", RootOrgID: root})
	f.store.Add(organizationstest.Seed{Name: "unreachable", RootOrgID: root})
	group := uuid.New()
	actor := accesscontrol.Actor{Kind: accesscontrol.ActorIdentity, ID: uuid.New()}
	f.memberships.byUser[actor.ID] = []service.Membership{{OrgID: direct}, {OrgID: viaGroup, ViaGroupID: &group}, {OrgID: root}}
	query := models.SubOrgQuery{RootOrgID: root}
	accessible, err := f.service.ListSubOrganizations(ctx, query, &actor)
	require.NoError(t, err)
	require.Equal(t, 2, accessible.TotalCount)
	require.Equal(t, direct, accessible.SubOrgs[0].ID())
	require.Equal(t, viaGroup, accessible.SubOrgs[1].ID())

	unrelated := accesscontrol.Actor{Kind: accesscontrol.ActorUser, ID: uuid.New()}
	none, err := f.service.ListSubOrganizations(ctx, query, &unrelated)
	require.NoError(t, err)
	require.Empty(t, none.SubOrgs)
	all, err := f.service.ListSubOrganizations(ctx, query, nil)
	require.NoError(t, err)
	require.Equal(t, 3, all.TotalCount)
}

func TestWithin_LockAndCountBillableOrgActors(t *testing.T) {
	f := arrange()
	ctx := context.Background()
	root := f.store.Add(organizationstest.Seed{Name: "root"})
	sub := f.store.Add(organizationstest.Seed{Name: "sub", RootOrgID: root})
	f.store.AddBillingActor(organizationstest.BillingActor{ID: uuid.New(), OrgID: root})
	project := uuid.NewString()
	f.store.AddBillingActor(organizationstest.BillingActor{ID: uuid.New(), OrgID: sub, Identity: true, OwnerProjectID: &project})

	before, err := f.service.CountBillableOrgActors(ctx, &sub)
	require.NoError(t, err)
	require.Equal(t, models.BillableActors{Identities: 1}, before)

	runner := pgtx.NewInMemoryRunner[store.Store](f.store, func() func() { return func() {} })
	svc := service.New(ctx, slog.New(slog.NewTextHandler(io.Discard, nil)), &service.Deps{Store: f.store, Tx: runner})
	err = runner.Run(ctx, func(ctx context.Context, _ store.Store, tx *pgtx.Tx) error {
		counts, err := svc.Within(tx).LockAndCountBillableOrgActors(ctx, &sub)
		require.NoError(t, err)
		require.Equal(t, &models.BillableActors{Users: 1, Identities: 1}, counts)
		missing := uuid.New()
		counts, err = svc.Within(tx).LockAndCountBillableOrgActors(ctx, &missing)
		require.NoError(t, err)
		require.Nil(t, counts)
		return nil
	})
	require.NoError(t, err)
	after, err := f.service.CountBillableOrgActors(ctx, &sub)
	require.NoError(t, err)
	require.Equal(t, before, after)
	breakdown, err := f.service.GetBillableIdentityOwnershipBreakdown(ctx, &root)
	require.NoError(t, err)
	require.Equal(t, []models.IdentityOwnership{{OrgID: sub, ProjectID: &project, Count: 1}}, breakdown)
}

func TestRenameSubOrganization_EmptyChangesLeaveStateUnchanged(t *testing.T) {
	f := arrange()
	ctx := context.Background()
	root := f.store.Add(organizationstest.Seed{Name: "root"})
	sub := f.store.Add(organizationstest.Seed{Name: "sub", RootOrgID: root})
	before, err := f.service.FindSubOrganization(ctx, root, sub)
	require.NoError(t, err)
	renamed, err := f.service.RenameSubOrganization(ctx, sub, models.SubOrgRename{})
	require.Error(t, err)
	require.Nil(t, renamed)
	after, err := f.service.FindSubOrganization(ctx, root, sub)
	require.NoError(t, err)
	require.Equal(t, before.Record(), after.Record())
}

func (privilegeSystem) UsesNewPrivilegeSystem(context.Context, uuid.UUID) (bool, error) {
	return true, nil
}

type fakeMemberships struct {
	byUser map[uuid.UUID][]service.Membership
}

func (m fakeMemberships) ListOrgMembershipsReaching(_ context.Context, actor accesscontrol.Actor) ([]service.Membership, error) {
	return m.byUser[actor.ID], nil
}

type fixture struct {
	store       *organizationstest.FakeStore
	grants      *accesscontroltest.FakeGrants
	memberships fakeMemberships
	service     *service.Service
}

func arrange() *fixture {
	logger := slog.New(slog.NewTextHandler(io.Discard, nil))
	f := &fixture{
		store:       organizationstest.NewFakeStore(),
		grants:      accesscontroltest.NewFakeGrants(),
		memberships: fakeMemberships{byUser: map[uuid.UUID][]service.Membership{}},
	}
	f.service = service.New(context.Background(), logger, &service.Deps{
		Store: f.store,
		Permission: orgpermission.NewService(orgpermission.Deps{
			Grants:          accesscontrolservice.NewActorGrants(logger, accesscontrolservice.ActorGrantsDeps{Grants: f.grants}),
			Roles:           accesscontrolservice.NewRoles(accesscontroltest.NewFakeRoles()),
			PrivilegeSystem: privilegeSystem{},
		}),
		Memberships:                f.memberships,
		DefaultUserTokenExpiration: "90d",
	})
	return f
}

// member gives a new user the role in the organization and returns them acting in it.
func (f *fixture) member(orgID, rootOrgID uuid.UUID, role string) *auth.Identity {
	userID := f.grants.NewUser()
	f.grants.AddMembership(accesscontrol.OrgScope(orgID), accesscontrol.Actor{Kind: accesscontrol.ActorUser, ID: userID}, true, accesscontroltest.RoleSeed{Role: role})
	return &auth.Identity{Actor: auth.ActorTypeUser, ActorID: userID, OrgID: orgID, RootOrgID: rootOrgID, Username: "ada@example.com"}
}

func requireError(t *testing.T, err error, status int, message string) {
	t.Helper()
	var apiErr *errutil.Error
	require.ErrorAs(t, err, &apiErr)
	require.Equal(t, status, apiErr.Status)
	require.Equal(t, message, apiErr.Message)
}

func TestGetOrganization(t *testing.T) {
	ctx := context.Background()

	t.Run("returns the actor's root organization with the default session lifetime", func(t *testing.T) {
		f := arrange()
		orgID := f.store.Add(organizationstest.Seed{Name: "acme"})

		org, err := f.service.GetOrganization(ctx, f.member(orgID, orgID, orgpermission.RoleMember), orgID)

		require.NoError(t, err)
		require.Equal(t, "acme", org.Name)
		require.Equal(t, "90d", *org.UserTokenExpiration)
	})

	t.Run("keeps the session lifetime the organization set", func(t *testing.T) {
		f := arrange()
		orgID := f.store.Add(organizationstest.Seed{Name: "acme", UserTokenExpiration: "30d"})

		org, err := f.service.GetOrganization(ctx, f.member(orgID, orgID, orgpermission.RoleMember), orgID)

		require.NoError(t, err)
		require.Equal(t, "30d", *org.UserTokenExpiration)
	})

	t.Run("returns the actor's sub-organization", func(t *testing.T) {
		f := arrange()
		rootID := f.store.Add(organizationstest.Seed{Name: "acme"})
		subID := f.store.Add(organizationstest.Seed{Name: "team", RootOrgID: rootID})

		org, err := f.service.GetOrganization(ctx, f.member(subID, rootID, orgpermission.RoleMember), subID)

		require.NoError(t, err)
		require.Equal(t, "team", org.Name)
	})

	t.Run("refuses another organization before looking anything up", func(t *testing.T) {
		f := arrange()
		orgID := f.store.Add(organizationstest.Seed{Name: "acme"})
		actor := f.member(orgID, orgID, orgpermission.RoleAdmin)

		_, err := f.service.GetOrganization(ctx, actor, uuid.New())

		requireError(t, err, 403, "Your token is scoped to organization with ID "+orgID.String()+", but this resource belongs to a different organization.")
	})

	t.Run("refuses an organization that no longer exists", func(t *testing.T) {
		f := arrange()
		missing := uuid.New()

		_, err := f.service.GetOrganization(ctx, f.member(missing, missing, orgpermission.RoleMember), missing)

		requireError(t, err, 404, "Organization with ID '"+missing.String()+"' not found")
	})

	t.Run("refuses a sub-organization that moved out of the actor's root", func(t *testing.T) {
		f := arrange()
		rootID := f.store.Add(organizationstest.Seed{Name: "acme"})
		otherRootID := f.store.Add(organizationstest.Seed{Name: "other"})
		subID := f.store.Add(organizationstest.Seed{Name: "team", RootOrgID: otherRootID})

		_, err := f.service.GetOrganization(ctx, f.member(subID, rootID, orgpermission.RoleMember), subID)

		requireError(t, err, 404, "Sub-organization with ID '"+subID.String()+"' not found")
	})
}

func TestListUserOrganizations(t *testing.T) {
	ctx := context.Background()
	f := arrange()
	userID, groupID := uuid.New(), uuid.New()
	joinedAt := time.Now().Add(-time.Hour)
	invited, accepted := "invited", "accepted"
	rootID := f.store.Add(organizationstest.Seed{Name: "acme"})
	subID := f.store.Add(organizationstest.Seed{Name: "team", RootOrgID: rootID})
	groupSubID := f.store.Add(organizationstest.Seed{Name: "via-group", RootOrgID: rootID})
	invitedID := f.store.Add(organizationstest.Seed{Name: "invited"})
	groupOnlyID := f.store.Add(organizationstest.Seed{Name: "group-only"})
	orphanSubID := f.store.Add(organizationstest.Seed{Name: "orphan", RootOrgID: groupOnlyID})
	f.memberships.byUser[userID] = []service.Membership{
		{OrgID: rootID, Status: &accepted, IsActive: true, CreatedAt: joinedAt, Roles: []string{"admin", "member"}},
		{OrgID: subID, Status: &accepted, IsActive: true, CreatedAt: joinedAt, Roles: []string{"member"}},
		{OrgID: groupSubID, ViaGroupID: &groupID, IsActive: true, CreatedAt: joinedAt, Roles: []string{"member"}},
		{OrgID: subID, ViaGroupID: &groupID, IsActive: true, CreatedAt: joinedAt, Roles: []string{"member"}},
		{OrgID: invitedID, Status: &invited, IsActive: true, CreatedAt: joinedAt, Roles: []string{"member"}},
		{OrgID: groupOnlyID, ViaGroupID: &groupID, IsActive: true, CreatedAt: joinedAt, Roles: []string{"admin"}},
		{OrgID: orphanSubID, Status: &accepted, IsActive: true, CreatedAt: joinedAt, Roles: []string{"member"}},
		{OrgID: uuid.New(), Status: &accepted, IsActive: true, CreatedAt: joinedAt, Roles: []string{"member"}},
	}

	t.Run("lists joined root organizations once per role, without invitations, groups or sub-organizations", func(t *testing.T) {
		organizations, err := f.service.ListUserOrganizations(ctx, userID)

		require.NoError(t, err)
		require.Len(t, organizations, 2)
		require.Equal(t, rootID, organizations[0].ID)
		require.Equal(t, "admin", organizations[0].UserRole)
		require.Equal(t, "member", organizations[1].UserRole)
		require.Equal(t, joinedAt, organizations[0].UserJoinedAt)
	})

	t.Run("reports an admin of a joined root organization", func(t *testing.T) {
		isAdmin, err := f.service.IsAdminOfAnyOrg(ctx, userID)
		require.NoError(t, err)
		require.True(t, isAdmin)

		isAdmin, err = f.service.IsAdminOfAnyOrg(ctx, uuid.New())
		require.NoError(t, err)
		require.False(t, isAdmin)
	})

	t.Run("lists root organizations with the sub-organizations the user reaches, each once", func(t *testing.T) {
		organizations, err := f.service.ListUserOrganizationsWithSubOrgs(ctx, userID)

		require.NoError(t, err)
		names := map[string][]string{}
		for _, organization := range organizations {
			names[organization.Name] = []string{}
			for _, subOrg := range organization.SubOrganizations {
				names[organization.Name] = append(names[organization.Name], subOrg.Name)
			}
		}
		require.Equal(t, map[string][]string{"acme": {"team", "via-group"}, "invited": {}}, names)
	})
}

func TestUpgradePrivilegeSystem(t *testing.T) {
	ctx := context.Background()

	t.Run("upgrades the organization and records who did it", func(t *testing.T) {
		f := arrange()
		orgID := f.store.Add(organizationstest.Seed{Name: "acme", OnOldPrivilegeSystem: true})

		upgraded, err := f.service.UpgradePrivilegeSystem(ctx, f.member(orgID, orgID, orgpermission.RoleAdmin), orgID)

		require.NoError(t, err)
		require.True(t, upgraded.ShouldUseNewPrivilegeSystem)
		require.Equal(t, "ada@example.com", *upgraded.PrivilegeUpgradeInitiatedByUsername)
		require.NotNil(t, upgraded.PrivilegeUpgradeInitiatedAt)
	})

	t.Run("refuses a member who is not an admin and leaves the organization as it was", func(t *testing.T) {
		f := arrange()
		orgID := f.store.Add(organizationstest.Seed{Name: "acme", OnOldPrivilegeSystem: true})

		_, err := f.service.UpgradePrivilegeSystem(ctx, f.member(orgID, orgID, orgpermission.RoleMember), orgID)

		requireError(t, err, 403, "Insufficient privileges - only the organization admin can upgrade the privilege system.")
		stored, findErr := f.store.FindView(ctx, orgID, pgtx.Primary)
		require.NoError(t, findErr)
		require.False(t, stored.ShouldUseNewPrivilegeSystem)
		require.Nil(t, stored.PrivilegeUpgradeInitiatedByUsername)
	})

	t.Run("refuses an organization already upgraded and keeps who upgraded it", func(t *testing.T) {
		f := arrange()
		orgID := f.store.Add(organizationstest.Seed{Name: "acme"})

		_, err := f.service.UpgradePrivilegeSystem(ctx, f.member(orgID, orgID, orgpermission.RoleAdmin), orgID)

		requireError(t, err, 400, "Privilege system already upgraded")
		stored, findErr := f.store.FindView(ctx, orgID, pgtx.Primary)
		require.NoError(t, findErr)
		require.Nil(t, stored.PrivilegeUpgradeInitiatedByUsername)
	})

	t.Run("refuses inside a sub-organization", func(t *testing.T) {
		f := arrange()
		rootID := f.store.Add(organizationstest.Seed{Name: "acme"})
		subID := f.store.Add(organizationstest.Seed{Name: "team", RootOrgID: rootID, OnOldPrivilegeSystem: true})

		_, err := f.service.UpgradePrivilegeSystem(ctx, f.member(subID, rootID, orgpermission.RoleAdmin), subID)

		requireError(t, err, 403, "Child organization cannot do this operation")
		stored, findErr := f.store.FindView(ctx, subID, pgtx.Primary)
		require.NoError(t, findErr)
		require.False(t, stored.ShouldUseNewPrivilegeSystem)
	})
}
