package pkiresourceaccesstest

import (
	"context"
	"errors"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/certificates/pkiresourceaccess/models"
	"github.com/infisical/api/internal/domain/certificates/pkiresourceaccess/store"
)

// Fixtures creates the rows the contract reads but the store does not write.
type Fixtures struct {
	NewProject       func(t *testing.T) (projectID string, orgID uuid.UUID)
	NewResource      func(t *testing.T, projectID string, rt models.ResourceType, name string) string
	NewActor         func(t *testing.T, orgID uuid.UUID, kind models.MemberKind) uuid.UUID
	AddOrgMember     func(t *testing.T, orgID uuid.UUID, kind models.MemberKind, actorID uuid.UUID, active bool)
	AddProjectMember func(t *testing.T, orgID uuid.UUID, projectID string, kind models.MemberKind, actorID uuid.UUID, role models.RoleAssignment)
	AddGroupMember   func(t *testing.T, groupID, actorID uuid.UUID)
	// AddResourceMember writes a grant the API cannot create (temporary or inactive).
	AddResourceMember func(t *testing.T, scope models.Scope, kind models.MemberKind, actorID uuid.UUID, active bool, role models.RoleAssignment) uuid.UUID
}

// RunStoreContract checks a Store against the behavior the service relies on.
func RunStoreContract(t *testing.T, s store.Store, fx Fixtures) {
	ctx := context.Background()

	newScope := func(t *testing.T, rt models.ResourceType) models.Scope {
		project, org := fx.NewProject(t)
		id := fx.NewResource(t, project, rt, "res-"+uuid.NewString()[:8])
		return models.Scope{OrgID: org, ProjectID: project, ResourceType: rt, ResourceID: id}
	}

	t.Run("FindResource finds each type only in its project", func(t *testing.T) {
		for _, rt := range []models.ResourceType{models.CertificateAuthority, models.CertificatePolicy, models.CertificateProfile} {
			project, _ := fx.NewProject(t)
			other, _ := fx.NewProject(t)
			id := fx.NewResource(t, project, rt, "named-"+string(rt))
			found, err := s.FindResource(ctx, project, rt, id)
			if err != nil || found == nil || found.ID != id || found.Name != "named-"+string(rt) {
				t.Fatalf("%s: found %+v, %v", rt, found, err)
			}
			if found, err := s.FindResource(ctx, other, rt, id); err != nil || found != nil {
				t.Fatalf("%s in other project: %+v, %v", rt, found, err)
			}
			if found, err := s.FindResource(ctx, project, rt, uuid.NewString()); err != nil || found != nil {
				t.Fatalf("%s missing: %+v, %v", rt, found, err)
			}
		}
	})

	t.Run("grants are inserted, listed, changed and deleted", func(t *testing.T) {
		scope := newScope(t, models.CertificateAuthority)
		user := fx.NewActor(t, scope.OrgID, models.MemberUser)
		group := fx.NewActor(t, scope.OrgID, models.MemberGroup)

		saved, err := s.InsertMembership(ctx, scope, models.MemberUser, user, models.RoleAdmin)
		if err != nil || saved == nil {
			t.Fatalf("insert: %+v, %v", saved, err)
		}
		if saved.Kind != models.MemberUser || saved.ActorID != user || !saved.IsActive || saved.ActiveRole(time.Now()) != models.RoleAdmin || !saved.HoldsPermanently(models.RoleAdmin) {
			t.Fatalf("saved = %+v", saved)
		}
		if _, err := s.InsertMembership(ctx, scope, models.MemberUser, user, models.RoleOperator); !errors.Is(err, store.ErrAlreadyGranted) {
			t.Fatalf("duplicate insert: %v", err)
		}
		if _, err := s.InsertMembership(ctx, scope, models.MemberGroup, group, models.RoleOperator); err != nil {
			t.Fatalf("insert group: %v", err)
		}

		list, err := s.ListMemberships(ctx, scope)
		if err != nil || len(list) != 2 {
			t.Fatalf("list = %+v, %v", list, err)
		}
		other := newScope(t, models.CertificateAuthority)
		if list, err := s.ListMemberships(ctx, other); err != nil || len(list) != 0 {
			t.Fatalf("other scope list = %+v, %v", list, err)
		}

		found, err := s.FindMembership(ctx, scope, saved.ID)
		if err != nil || found == nil || found.ID != saved.ID {
			t.Fatalf("find = %+v, %v", found, err)
		}
		if found, err := s.FindMembership(ctx, other, saved.ID); err != nil || found != nil {
			t.Fatalf("find out of scope = %+v, %v", found, err)
		}
		of, err := s.FindMembershipOf(ctx, scope, models.MemberGroup, group)
		if err != nil || of == nil || of.Kind != models.MemberGroup {
			t.Fatalf("find of = %+v, %v", of, err)
		}
		if of, err := s.FindMembershipOf(ctx, scope, models.MemberIdentity, user); err != nil || of != nil {
			t.Fatalf("find of wrong kind = %+v, %v", of, err)
		}

		if err := s.ReplaceRole(ctx, saved.ID, models.RoleOperator); err != nil {
			t.Fatalf("replace: %v", err)
		}
		found, _ = s.FindMembership(ctx, scope, saved.ID)
		if found.ActiveRole(time.Now()) != models.RoleOperator || len(found.Roles) != 1 || found.HoldsPermanently(models.RoleAdmin) {
			t.Fatalf("after replace = %+v", found)
		}

		if err := s.DeleteMembership(ctx, saved.ID); err != nil {
			t.Fatalf("delete: %v", err)
		}
		if found, err := s.FindMembership(ctx, scope, saved.ID); err != nil || found != nil {
			t.Fatalf("after delete = %+v, %v", found, err)
		}
		if err := s.LockLastAdmin(ctx, scope); err != nil {
			t.Fatalf("lock last admin: %v", err)
		}
		if err := s.LockOrgAccess(ctx, scope.OrgID, user); err != nil {
			t.Fatalf("lock org access: %v", err)
		}
	})

	t.Run("Standing reads direct and group access", func(t *testing.T) {
		scope := newScope(t, models.CertificatePolicy)
		now := time.Now()
		user := fx.NewActor(t, scope.OrgID, models.MemberUser)
		group := fx.NewActor(t, scope.OrgID, models.MemberGroup)
		fx.AddGroupMember(t, group, user)
		fx.AddOrgMember(t, scope.OrgID, models.MemberGroup, group, true)
		fx.AddProjectMember(t, scope.OrgID, scope.ProjectID, models.MemberGroup, group, models.RoleAssignment{Role: "member"})
		if _, err := s.InsertMembership(ctx, scope, models.MemberGroup, group, models.RoleOperator); err != nil {
			t.Fatalf("insert: %v", err)
		}

		st, err := s.Standing(ctx, scope.OrgID, scope.ProjectID, models.MemberUser, user, &scope)
		if err != nil {
			t.Fatalf("standing: %v", err)
		}
		if !st.InOrg || !st.IsProductMember(now) || st.IsProjectAdmin(now) || !st.HasResourceMembership || len(st.ResourceRoles) != 1 || st.ResourceRoles[0].Role != "operator" {
			t.Fatalf("user via group = %+v", st)
		}
		if st, _ := s.Standing(ctx, scope.OrgID, scope.ProjectID, models.MemberGroup, group, nil); !st.InOrg || !st.IsProductMember(now) || st.HasResourceMembership {
			t.Fatalf("group = %+v", st)
		}

		deactivated := fx.NewActor(t, scope.OrgID, models.MemberUser)
		fx.AddGroupMember(t, group, deactivated)
		fx.AddOrgMember(t, scope.OrgID, models.MemberUser, deactivated, false)
		if st, _ := s.Standing(ctx, scope.OrgID, scope.ProjectID, models.MemberUser, deactivated, nil); st.InOrg {
			t.Fatalf("a direct deactivated org membership wins over a group: %+v", st)
		}

		identity := fx.NewActor(t, scope.OrgID, models.MemberIdentity)
		fx.AddOrgMember(t, scope.OrgID, models.MemberIdentity, identity, true)
		fx.AddProjectMember(t, scope.OrgID, scope.ProjectID, models.MemberIdentity, identity, models.RoleAssignment{Role: "admin"})
		fx.AddResourceMember(t, scope, models.MemberIdentity, identity, false, models.RoleAssignment{Role: "admin"})
		st, _ = s.Standing(ctx, scope.OrgID, scope.ProjectID, models.MemberIdentity, identity, &scope)
		if !st.InOrg || !st.IsProjectAdmin(now) || st.HasResourceMembership {
			t.Fatalf("identity with an inactive grant = %+v", st)
		}

		stranger := fx.NewActor(t, scope.OrgID, models.MemberUser)
		if st, _ := s.Standing(ctx, scope.OrgID, scope.ProjectID, models.MemberUser, stranger, &scope); st.InOrg || len(st.ProductRoles) != 0 {
			t.Fatalf("stranger = %+v", st)
		}
	})

	t.Run("MyResourceRoles lists direct and group grants of one type", func(t *testing.T) {
		scope := newScope(t, models.CertificateProfile)
		second := fx.NewResource(t, scope.ProjectID, models.CertificateProfile, "second")
		policy := fx.NewResource(t, scope.ProjectID, models.CertificatePolicy, "policy")
		user := fx.NewActor(t, scope.OrgID, models.MemberUser)
		group := fx.NewActor(t, scope.OrgID, models.MemberGroup)
		fx.AddGroupMember(t, group, user)
		secondScope, policyScope := scope, scope
		secondScope.ResourceID = second
		policyScope.ResourceType, policyScope.ResourceID = models.CertificatePolicy, policy

		if _, err := s.InsertMembership(ctx, scope, models.MemberUser, user, models.RoleOperator); err != nil {
			t.Fatal(err)
		}
		if _, err := s.InsertMembership(ctx, secondScope, models.MemberGroup, group, models.RoleAdmin); err != nil {
			t.Fatal(err)
		}
		if _, err := s.InsertMembership(ctx, policyScope, models.MemberUser, user, models.RoleAdmin); err != nil {
			t.Fatal(err)
		}
		held, err := s.MyResourceRoles(ctx, scope.ProjectID, models.CertificateProfile, models.MemberUser, user)
		if err != nil {
			t.Fatal(err)
		}
		roles := models.MyRoles(held, time.Now())
		if len(roles) != 2 || roles[scope.ResourceID] != models.RoleOperator || roles[second] != models.RoleAdmin {
			t.Fatalf("roles = %+v", roles)
		}
	})
}
