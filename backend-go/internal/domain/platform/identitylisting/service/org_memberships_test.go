package service_test

import (
	"testing"

	"github.com/google/uuid"
	"github.com/stretchr/testify/require"

	"github.com/infisical/api/internal/domain/platform/identitylisting/service"
	"github.com/infisical/api/internal/domain/platform/organizations/orgpermission"
	"github.com/infisical/api/internal/platform/auth"
)

func TestPageOrgIdentityMemberships(t *testing.T) {
	orgID := uuid.New()
	actor := &auth.Identity{OrgID: orgID, Actor: auth.ActorTypeUser, ActorID: uuid.New()}
	f := newFixture(orgpermission.RoleAdmin)
	project := "p1"
	f.identity(orgID, "beta", nil, "member")
	f.identity(orgID, "Alpha", nil, "admin")
	f.identity(orgID, "roleless", nil)
	scoped := f.identity(orgID, "scoped", &project, "member")
	f.identity(uuid.New(), "elsewhere", nil, "admin")
	f.locked[scoped] = []string{"universal-auth"}

	docs, total, err := f.svc.PageOrgIdentityMemberships(t.Context(), actor, "", nil, service.Page{})
	require.NoError(t, err)
	require.Equal(t, []string{"Alpha", "beta", "scoped"}, names(docs))
	require.Equal(t, 3, total)
	require.Equal(t, []string{"universal-auth"}, docs[2].Locked)

	docs, total, err = f.svc.PageOrgIdentityMemberships(t.Context(), actor, "ET", []string{"member"}, service.Page{})
	require.NoError(t, err)
	require.Equal(t, []string{"beta"}, names(docs))
	require.Equal(t, 1, total)

	docs, total, err = f.svc.PageOrgIdentityMemberships(t.Context(), actor, "", []string{""}, service.Page{})
	require.NoError(t, err)
	require.Empty(t, docs)
	require.Zero(t, total)

	docs, total, err = f.svc.PageOrgIdentityMemberships(t.Context(), actor, "", nil, service.Page{Limit: 1, Offset: 1})
	require.NoError(t, err)
	require.Equal(t, []string{"beta"}, names(docs))
	require.Equal(t, 3, total)

	denied := newFixture(orgpermission.RoleNoAccess)
	_, _, err = denied.svc.PageOrgIdentityMemberships(t.Context(), actor, "", nil, service.Page{})
	requireStatus(t, err, 403, "")
}

func TestGetOrgIdentityMembership(t *testing.T) {
	orgID := uuid.New()
	actor := &auth.Identity{OrgID: orgID, Actor: auth.ActorTypeUser, ActorID: uuid.New()}

	t.Run("checks permission before looking the identity up", func(t *testing.T) {
		f := newFixture(orgpermission.RoleNoAccess)
		_, err := f.svc.GetOrgIdentityMembership(t.Context(), actor, uuid.New())
		requireStatus(t, err, 403, "")
	})

	t.Run("a missing or roleless membership is not found", func(t *testing.T) {
		f := newFixture(orgpermission.RoleAdmin)
		roleless := f.identity(orgID, "roleless", nil)
		for _, id := range []uuid.UUID{uuid.New(), roleless} {
			_, err := f.svc.GetOrgIdentityMembership(t.Context(), actor, id)
			requireStatus(t, err, 404, "Identity membership not found")
		}
	})

	t.Run("returns every role of a project-owned identity", func(t *testing.T) {
		f := newFixture(orgpermission.RoleAdmin)
		project := "p1"
		id := f.identity(orgID, "scoped", &project, "member", "admin")
		doc, err := f.svc.GetOrgIdentityMembership(t.Context(), actor, id)
		require.NoError(t, err)
		require.Len(t, doc.Membership.Roles, 2)
	})
}
