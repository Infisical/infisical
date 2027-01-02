package service_test

import (
	"context"
	"log/slog"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/stretchr/testify/require"

	access "github.com/infisical/api/internal/domain/platform/accesscontrol/models"
	"github.com/infisical/api/internal/domain/platform/organizations/orgpermission"
	"github.com/infisical/api/internal/domain/platform/orgmembers/models"
	"github.com/infisical/api/internal/domain/platform/orgmembers/service"
	"github.com/infisical/api/internal/domain/platform/orgmembers/store"
	orgmemberstest "github.com/infisical/api/internal/domain/platform/orgmembers/testing"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
)

type permissions struct {
	role   string
	scopes []orgpermission.ActionScope
}

func (p *permissions) GetOrgPermission(_ context.Context, _ *auth.Identity, orgID uuid.UUID, scope orgpermission.ActionScope) (*orgpermission.Permission, error) {
	p.scopes = append(p.scopes, scope)
	m := access.RestoreHeldMembership(access.HeldMembershipRecord{ID: uuid.New(), IsActive: true, Scope: access.OrgScope(orgID),
		Roles: []access.RoleAssignmentRecord{{Role: p.role}}})
	return orgpermission.FromGrants(access.RestoreActorGrants([]access.HeldMembership{m}, nil, nil, ""), nil, false, true, time.Now())
}

type fixture struct {
	svc   *service.Service
	store *orgmemberstest.FakeStore
	perms *permissions
	actor *auth.Identity
	orgID uuid.UUID
}

func newFixture(t *testing.T, role string) *fixture {
	t.Helper()
	f := &fixture{store: orgmemberstest.NewFakeStore(), perms: &permissions{role: role}, orgID: uuid.New()}
	f.svc = service.New(t.Context(), slog.New(slog.DiscardHandler), &service.Deps{Store: f.store, Permissions: f.perms, Now: time.Now})
	f.actor = &auth.Identity{Actor: auth.ActorTypeUser, ActorID: uuid.New(), OrgID: f.orgID, RootOrgID: f.orgID}
	return f
}

func (f *fixture) addMember(orgID uuid.UUID, name string) models.MemberDetail {
	m := models.MemberDetail{Member: models.Member{ID: uuid.New(), OrgID: orgID, Role: "member",
		User: models.User{ID: uuid.New(), Username: name, FirstName: &name}}}
	f.store.AddMember(m)
	return m
}

func requireError(t *testing.T, err error, status int, message string) {
	t.Helper()
	var e *errutil.Error
	require.ErrorAs(t, err, &e)
	require.Equal(t, status, e.Status)
	require.Equal(t, message, e.Message)
}

func TestListAndGetMembers(t *testing.T) {
	f := newFixture(t, "admin")
	amy := f.addMember(f.orgID, "Amy")
	other := f.addMember(uuid.New(), "Bob")

	members, err := f.svc.ListMembers(t.Context(), f.actor, f.orgID)
	require.NoError(t, err)
	require.Len(t, members, 1)
	require.Equal(t, models.StatusAccepted, members[0].EffectiveStatus())

	got, err := f.svc.GetMember(t.Context(), f.actor, f.orgID, amy.ID.String())
	require.NoError(t, err)
	require.Equal(t, amy.User.ID, got.User.ID)

	_, err = f.svc.GetMember(t.Context(), f.actor, f.orgID, other.ID.String())
	requireError(t, err, 404, "Organization membership with ID '"+other.ID.String()+"' not found")
	_, err = f.svc.GetMember(t.Context(), f.actor, f.orgID, "not-a-uuid")
	requireError(t, err, 404, "Organization membership with ID 'not-a-uuid' not found")
	require.Equal(t, orgpermission.ScopeAny, f.perms.scopes[0])
}

func TestReadsRequireMemberRead(t *testing.T) {
	f := newFixture(t, "no-access")
	m := f.addMember(f.orgID, "Amy")

	_, err := f.svc.ListMembers(t.Context(), f.actor, f.orgID)
	requireError(t, err, 403, "You are not allowed to read on member")
	// The permission check runs before the lookup, so a missing membership still reads as 403.
	_, err = f.svc.GetMember(t.Context(), f.actor, f.orgID, uuid.NewString())
	requireError(t, err, 403, "You are not allowed to read on member")
	_, err = f.svc.ListProjectMemberships(t.Context(), f.actor, m.ID.String(), models.ProjectMembershipQuery{OrgID: f.orgID})
	requireError(t, err, 403, "You are not allowed to read on member")
}

func TestListProjects(t *testing.T) {
	f := newFixture(t, "no-access")
	f.store.AddProject(store.ActorUser, f.actor.ActorID, models.Project{ID: "p1", Name: "beta", OrgID: f.orgID})
	f.store.AddProject(store.ActorUser, f.actor.ActorID, models.Project{ID: "p2", Name: "Alpha", OrgID: f.orgID})
	f.store.AddProject(store.ActorUser, f.actor.ActorID, models.Project{ID: "p3", Name: "other", OrgID: uuid.New()})

	projects, err := f.svc.ListProjects(t.Context(), f.actor, f.orgID)
	require.NoError(t, err)
	require.Equal(t, []string{"p2", "p1"}, []string{projects[0].ID, projects[1].ID})

	identity := &auth.Identity{Actor: auth.ActorTypeIdentity, ActorID: uuid.New(), OrgID: f.orgID}
	f.store.AddProject(store.ActorIdentity, identity.ActorID, models.Project{ID: "p4", Name: "id", OrgID: f.orgID})
	projects, err = f.svc.ListProjects(t.Context(), identity, f.orgID)
	require.NoError(t, err)
	require.Len(t, projects, 1)

	_, err = f.svc.ListProjects(t.Context(), &auth.Identity{Actor: auth.ActorTypeService, OrgID: f.orgID}, f.orgID)
	requireError(t, err, 400, "Invalid actor type")
}

func TestListProjectMemberships(t *testing.T) {
	f := newFixture(t, "admin")
	m := f.addMember(f.orgID, "Amy")
	f.store.AddProjectMembership(f.orgID, models.ProjectMembership{ID: uuid.New(), ProjectName: "one", ProjectType: "kms",
		User: m.User, Roles: []models.ProjectRole{{ID: uuid.New(), Role: "admin"}}})
	other := f.addMember(uuid.New(), "Bob")

	page, err := f.svc.ListProjectMemberships(t.Context(), f.actor, m.ID.String(), models.ProjectMembershipQuery{OrgID: f.orgID})
	require.NoError(t, err)
	require.Equal(t, 1, page.TotalCount)

	missing := uuid.NewString()
	_, err = f.svc.ListProjectMemberships(t.Context(), f.actor, missing, models.ProjectMembershipQuery{OrgID: f.orgID})
	requireError(t, err, 404, "Organization membership with ID '"+missing+"' not found")
	_, err = f.svc.ListProjectMemberships(t.Context(), f.actor, other.ID.String(), models.ProjectMembershipQuery{OrgID: f.orgID})
	requireError(t, err, 404, "Failed to find organization membership")
}

func TestListUserAccess(t *testing.T) {
	f := newFixture(t, "admin")
	amy := f.addMember(f.orgID, "Amy")
	groupOnly := models.User{ID: uuid.New(), Username: "gus"}
	devs := []models.AccessGroup{{ID: uuid.New(), Name: "devs", Slug: "devs", Roles: []models.GroupRole{{Role: "admin"}}}}
	f.store.AddGroupUserAccess(f.orgID, models.GroupUserAccess{User: amy.User, Groups: devs})
	f.store.AddGroupUserAccess(f.orgID, models.GroupUserAccess{User: groupOnly, Groups: devs})

	access, err := f.svc.ListUserAccess(t.Context(), f.actor, f.orgID)
	require.NoError(t, err)
	require.Len(t, access, 2)
	require.Equal(t, amy.User.ID, access[0].User.ID)
	require.NotNil(t, access[0].Membership)
	require.Len(t, access[0].Groups, 1)
	require.Equal(t, groupOnly.ID, access[1].User.ID)
	require.Nil(t, access[1].Membership)
}

func TestListUserAccessHidesGroupsFromMembersWhoCannotReadThem(t *testing.T) {
	f := newFixture(t, "no-access")
	_, err := f.svc.ListUserAccess(t.Context(), f.actor, f.orgID)
	requireError(t, err, 403, "You are not allowed to read on member")
	_, err = f.svc.ListGroups(t.Context(), f.actor, f.orgID)
	requireError(t, err, 403, "You are not allowed to read on groups")
	_, err = f.svc.ListAvailableUsers(t.Context(), f.actor)
	requireError(t, err, 403, "You are not allowed to read on member")
}
