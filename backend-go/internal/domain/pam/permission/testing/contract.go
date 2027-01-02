package pampermissiontest

import (
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/pam/permission/models"
	"github.com/infisical/api/internal/domain/pam/permission/store"
)

// Fixtures seeds the rows a store reads. FakeStore implements it; the Postgres test inserts real rows.
type Fixtures interface {
	NewProject() (orgID uuid.UUID, projectID string)
	// NewActor creates a user or identity with an active membership in the org.
	NewActor(orgID uuid.UUID, kind models.ActorKind) models.Actor
	NewGroup(orgID uuid.UUID, members ...models.Actor) models.Actor
	GrantProject(orgID uuid.UUID, projectID string, holder models.Actor, roles ...models.RoleGrant)
	GrantResource(orgID uuid.UUID, projectID string, holder models.Actor, resource models.Resource, isActive bool, roles ...models.RoleGrant) models.Membership
}

func RunStoreContract(t *testing.T, s store.Store, fx Fixtures) {
	t.Helper()
	ctx := t.Context()

	t.Run("project access through a group", func(t *testing.T) {
		orgID, projectID := fx.NewProject()
		user := fx.NewActor(orgID, models.ActorUser)
		outsider := fx.NewActor(orgID, models.ActorUser)
		fx.GrantProject(orgID, projectID, fx.NewGroup(orgID, user), models.RoleGrant{Slug: "admin"})

		access, err := s.FindProjectAccess(ctx, orgID, projectID, user)
		if err != nil || access == nil || !access.IsAdmin(time.Now()) {
			t.Fatalf("access = %+v, err = %v", access, err)
		}
		access, err = s.FindProjectAccess(ctx, orgID, projectID, outsider)
		if err != nil || access != nil {
			t.Fatalf("outsider access = %+v, err = %v", access, err)
		}
	})

	t.Run("org membership", func(t *testing.T) {
		orgID, _ := fx.NewProject()
		otherOrg, _ := fx.NewProject()
		identity := fx.NewActor(orgID, models.ActorIdentity)
		for org, want := range map[uuid.UUID]bool{orgID: true, otherOrg: false} {
			got, err := s.IsOrgMember(ctx, org, identity)
			if err != nil || got != want {
				t.Fatalf("IsOrgMember(%s) = %v, %v; want %v", org, got, err, want)
			}
		}
	})

	t.Run("resource memberships filtered by resource and attributed to the actor", func(t *testing.T) {
		orgID, projectID := fx.NewProject()
		user := fx.NewActor(orgID, models.ActorUser)
		folder := models.Resource{Type: models.ResourceFolder, ID: uuid.NewString()}
		account := models.Resource{Type: models.ResourceAccount, ID: uuid.NewString()}
		end := time.Now().Add(time.Hour).UTC().Truncate(time.Millisecond)
		direct := fx.GrantResource(orgID, projectID, user, folder, true, models.RoleGrant{Slug: "operator", IsTemporary: true, EndsAt: &end})
		viaGroup := fx.GrantResource(orgID, projectID, fx.NewGroup(orgID, user), account, false, models.RoleGrant{Slug: "auditor"})

		all, err := s.ListResourceMemberships(ctx, projectID, []models.Actor{user}, nil)
		if err != nil || len(all) != 2 {
			t.Fatalf("all = %+v, err = %v", all, err)
		}
		only, err := s.ListResourceMemberships(ctx, projectID, []models.Actor{user}, []models.Resource{folder})
		if err != nil || len(only) != 1 {
			t.Fatalf("folder only = %+v, err = %v", only, err)
		}
		got := only[0].Membership
		if got.ID != direct.ID || only[0].Actor != user || got.ResourceID != folder.ID || !got.IsActive ||
			len(got.Roles) != 1 || got.Roles[0].Slug != "operator" || !got.Roles[0].IsTemporary || !got.Roles[0].EndsAt.Equal(end) {
			t.Fatalf("folder membership = %+v", got)
		}
		grouped, err := s.ListResourceMemberships(ctx, projectID, []models.Actor{user}, []models.Resource{account})
		if err != nil || len(grouped) != 1 || grouped[0].Membership.ID != viaGroup.ID || grouped[0].Membership.IsActive ||
			grouped[0].Membership.ActorGroupID == nil {
			t.Fatalf("group membership = %+v, err = %v", grouped, err)
		}
	})
}
