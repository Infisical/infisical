package service_test

import (
	"context"
	"encoding/json"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/stretchr/testify/require"

	access "github.com/infisical/api/internal/domain/platform/accesscontrol/models"
	"github.com/infisical/api/internal/domain/platform/identitylisting/models"
	"github.com/infisical/api/internal/domain/platform/identitylisting/service"
	identitylistingtest "github.com/infisical/api/internal/domain/platform/identitylisting/testing"
	"github.com/infisical/api/internal/domain/platform/organizations/orgpermission"
	projectmodels "github.com/infisical/api/internal/domain/platform/projects/models"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/permission/casl"
	"github.com/infisical/api/internal/platform/searchresource"
)

type fixture struct {
	store      *identitylistingtest.FakeStore
	seed       identitylistingtest.FakeSeeder
	identities map[uuid.UUID]models.Identity
	methods    map[uuid.UUID][]string
	locked     map[uuid.UUID][]string
	role       string
	checked    int
	svc        *service.Service
}

func newFixture(role string) *fixture {
	f := &fixture{store: identitylistingtest.NewFakeStore(), identities: map[uuid.UUID]models.Identity{},
		methods: map[uuid.UUID][]string{}, locked: map[uuid.UUID][]string{}, role: role}
	f.seed = identitylistingtest.FakeSeeder{Store: f.store}
	f.svc = service.New(context.Background(), nil, &service.Deps{Store: f.store, Identities: f, Projects: f, Permissions: f, OrgMembers: f, Access: f})
	return f
}

func (f *fixture) identity(orgID uuid.UUID, name string, projectID *string, roles ...string) uuid.UUID {
	id := uuid.New()
	f.identities[id] = models.Identity{ID: id, OrgID: orgID, Name: name, ProjectID: projectID}
	f.seed.AddMembership(nil, identitylistingtest.Membership{OrgID: orgID, IdentityID: id, Roles: roles})
	return id
}

func (f *fixture) Facts(_ context.Context, ids []uuid.UUID) (map[uuid.UUID]models.Identity, error) {
	out := map[uuid.UUID]models.Identity{}
	for _, id := range ids {
		if v, ok := f.identities[id]; ok {
			out[id] = v
		}
	}
	return out, nil
}
func (f *fixture) AuthMethods(context.Context, []uuid.UUID) (map[uuid.UUID][]string, error) {
	return f.methods, nil
}
func (f *fixture) Metadata(context.Context, []uuid.UUID) (map[uuid.UUID][]models.Metadata, error) {
	return nil, nil
}
func (f *fixture) LockedAuthMethods(context.Context, []uuid.UUID) (map[uuid.UUID][]string, error) {
	return f.locked, nil
}
func (f *fixture) ListByIDs(context.Context, []string, []uuid.UUID) ([]*projectmodels.Project, error) {
	return nil, nil
}
func (f *fixture) GetOrgPermission(_ context.Context, _ *auth.Identity, orgID uuid.UUID, _ orgpermission.ActionScope) (*orgpermission.Permission, error) {
	f.checked++
	m := access.RestoreHeldMembership(access.HeldMembershipRecord{ID: uuid.New(), IsActive: true, Scope: access.OrgScope(orgID),
		Roles: []access.RoleAssignmentRecord{{Role: f.role}}})
	return orgpermission.FromGrants(access.RestoreActorGrants([]access.HeldMembership{m}, nil, nil, ""), nil, false, true, time.Now())
}
func (f *fixture) HasEffectiveOrgMembership(context.Context, uuid.UUID, uuid.UUID) (bool, error) {
	return false, nil
}
func (f *fixture) OrgProjectIDs(context.Context, uuid.UUID) ([]string, error) { return nil, nil }
func (f *fixture) ReachableProjectIDs(context.Context, *auth.Identity) ([]string, error) {
	return nil, nil
}
func (f *fixture) ProjectRules(context.Context, *auth.Identity, string) (*casl.Ability, error) {
	return nil, nil
}

func requireStatus(t *testing.T, err error, status int, message string) {
	t.Helper()
	var e *errutil.Error
	require.ErrorAs(t, err, &e)
	require.Equal(t, status, e.Status)
	if message != "" {
		require.Equal(t, message, e.Message)
	}
}

func names(docs []service.OrgMembership) []string {
	out := []string{}
	for _, d := range docs {
		out = append(out, d.Identity.Name)
	}
	return out
}

func TestGetOrgMembership(t *testing.T) {
	orgID := uuid.New()
	actor := &auth.Identity{OrgID: orgID, Actor: auth.ActorTypeUser, ActorID: uuid.New()}

	t.Run("reports a missing identity before checking permission", func(t *testing.T) {
		f := newFixture(orgpermission.RoleNoAccess)
		missing := uuid.NewString()
		_, err := f.svc.GetOrgMembership(t.Context(), actor, missing)
		requireStatus(t, err, 404, "Failed to find identity with id "+missing)
		require.Zero(t, f.checked)
	})

	t.Run("forbids an actor who cannot read identities", func(t *testing.T) {
		f := newFixture(orgpermission.RoleNoAccess)
		id := f.identity(orgID, "ci", nil, "member")
		_, err := f.svc.GetOrgMembership(t.Context(), actor, id.String())
		requireStatus(t, err, 403, "")
	})

	t.Run("returns the first role, auth methods and lockouts", func(t *testing.T) {
		f := newFixture(orgpermission.RoleAdmin)
		id := f.identity(orgID, "ci", nil, "member", "admin")
		f.methods[id] = []string{"universal-auth", "tls-cert-auth"}
		f.locked[id] = []string{"universal-auth"}
		doc, err := f.svc.GetOrgMembership(t.Context(), actor, id.String())
		require.NoError(t, err)
		require.Equal(t, "member", doc.Role.Role)
		require.Equal(t, []string{"universal-auth", "tls-cert-auth"}, doc.Methods)
		require.Equal(t, []string{"universal-auth"}, doc.Locked)
	})

	t.Run("hides a project-owned identity", func(t *testing.T) {
		f := newFixture(orgpermission.RoleAdmin)
		project := "p1"
		id := f.identity(orgID, "scoped", &project, "member")
		_, err := f.svc.GetOrgMembership(t.Context(), actor, id.String())
		requireStatus(t, err, 404, "")
	})
}

func TestListOrgMemberships(t *testing.T) {
	orgID := uuid.New()
	actor := &auth.Identity{OrgID: orgID, Actor: auth.ActorTypeUser, ActorID: uuid.New()}
	f := newFixture(orgpermission.RoleAdmin)
	project := "p1"
	f.identity(orgID, "beta", nil, "member")
	f.identity(orgID, "Alpha", nil, "admin")
	f.identity(orgID, "roleless", nil)
	f.identity(orgID, "scoped", &project, "member")
	f.identity(uuid.New(), "elsewhere", nil, "admin")

	docs, total, err := f.svc.ListOrgMemberships(t.Context(), actor, orgID, "", service.Page{})
	require.NoError(t, err)
	require.Equal(t, []string{"Alpha", "beta"}, names(docs))
	require.Equal(t, 4, total)

	docs, total, err = f.svc.ListOrgMemberships(t.Context(), actor, orgID, "bet", service.Page{Descending: true})
	require.NoError(t, err)
	require.Equal(t, []string{"beta"}, names(docs))
	require.Equal(t, 1, total)

	docs, _, err = f.svc.ListOrgMemberships(t.Context(), actor, orgID, "", service.Page{Limit: 1, Offset: 1})
	require.NoError(t, err)
	require.Equal(t, []string{"beta"}, names(docs))

	denied := newFixture(orgpermission.RoleNoAccess)
	_, _, err = denied.svc.ListOrgMemberships(t.Context(), actor, orgID, "", service.Page{})
	requireStatus(t, err, 403, "")
}

func TestSearchOrgMemberships(t *testing.T) {
	orgID := uuid.New()
	actor := &auth.Identity{OrgID: orgID, Actor: auth.ActorTypeUser, ActorID: uuid.New()}
	f := newFixture(orgpermission.RoleAdmin)
	a := f.identity(orgID, "a", nil, "member")
	f.identity(orgID, "b", nil, "admin")
	f.identity(orgID, "c", nil)
	f.methods[a] = []string{"universal-auth", "tls-cert-auth"}

	docs, total, err := f.svc.SearchOrgMemberships(t.Context(), actor, searchresource.Filter{}, service.Page{OrderBy: service.OrderByRole})
	require.NoError(t, err)
	require.Equal(t, 2, total)
	require.Equal(t, []string{"b", "a"}, names(docs))
	require.Equal(t, []string{"universal-auth"}, docs[1].Methods)

	var byRole searchresource.Filter
	require.NoError(t, json.Unmarshal([]byte(`{"role":{"$eq":"member"}}`), &byRole))
	docs, total, err = f.svc.SearchOrgMemberships(t.Context(), actor, byRole, service.Page{})
	require.NoError(t, err)
	require.Equal(t, 1, total)
	require.Equal(t, []string{"a"}, names(docs))
}
