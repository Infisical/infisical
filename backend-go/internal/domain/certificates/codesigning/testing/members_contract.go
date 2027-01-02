package codesigningtest

import (
	"context"
	"testing"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/certificates/codesigning/models"
	"github.com/infisical/api/internal/domain/certificates/codesigning/store"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

// Principal says where a new user, identity or group is a member. Users get the username, else a unique one.
type Principal struct {
	Kind      models.MemberKind
	Username  string
	OrgActive *bool
	InProject bool
}

// MemberFixtures create the principals the membership contract reads.
type MemberFixtures struct {
	Fixtures
	NewPrincipal func(t *testing.T, orgID uuid.UUID, projectID string, p Principal) models.MemberRef
	AddToGroup   func(t *testing.T, kind models.MemberKind, groupID, memberID uuid.UUID)
	// Tx runs work in a transaction over the store, as the service does.
	Tx pgtx.Runner[store.Store]
}

// RunMemberStoreContract is the signer membership behavior every store.Store must have.
func RunMemberStoreContract(t *testing.T, s store.Store, fx MemberFixtures) {
	t.Helper()
	ctx := t.Context()
	active, inactive := true, false

	setup := func(t *testing.T) (string, uuid.UUID, uuid.UUID) {
		t.Helper()
		project, org := fx.NewProject(t)
		signer := fx.NewSigner(t, models.Record{ProjectID: project, Name: "members", Status: models.StatusActive})
		return project, org, signer.ID
	}

	t.Run("create, find, list, update and delete a membership", func(t *testing.T) {
		project, org, signer := setup(t)
		user := fx.NewPrincipal(t, org, project, Principal{Kind: models.MemberUser, OrgActive: &active, InProject: true})
		group := fx.NewPrincipal(t, org, project, Principal{Kind: models.MemberGroup, OrgActive: &active, InProject: true})
		for _, ref := range []models.MemberRef{user, group} {
			created, err := s.CreateMember(ctx, &store.NewMember{OrgID: org, ProjectID: project, SignerID: signer, Member: ref, Role: models.RoleOperator})
			if err != nil || created.Kind() != ref.Kind || created.Role != "operator" {
				t.Fatalf("CreateMember(%s): %+v %v", ref, created, err)
			}
		}
		members, err := s.ListMembers(ctx, project, signer)
		if err != nil || len(members) != 2 || members[0].Kind() != models.MemberUser || members[1].Kind() != models.MemberGroup {
			t.Fatalf("ListMembers: %+v %v", members, err)
		}
		if members[0].Details == nil || members[0].Details.Username == nil || members[1].Details == nil || members[1].Details.Slug == nil {
			t.Fatalf("details missing: %+v %+v", members[0].Details, members[1].Details)
		}
		if other, err := s.ListMembers(ctx, "other-project", signer); err != nil || len(other) != 0 {
			t.Fatalf("ListMembers of another project: %+v %v", other, err)
		}
		found, err := s.FindMember(ctx, project, signer, user)
		if err != nil || found == nil || found.MembershipID != members[0].MembershipID {
			t.Fatalf("FindMember: %+v %v", found, err)
		}
		if err := s.UpdateMemberRole(ctx, found.MembershipID, models.RoleAuditor); err != nil {
			t.Fatal(err)
		}
		if found, _ = s.FindMember(ctx, project, signer, user); found.Role != "auditor" || found.CustomRoleID != nil {
			t.Fatalf("role not updated: %+v", found)
		}
		if err := s.DeleteMember(ctx, found.MembershipID); err != nil {
			t.Fatal(err)
		}
		if found, err = s.FindMember(ctx, project, signer, user); found != nil || err != nil {
			t.Fatalf("FindMember after delete: %+v %v", found, err)
		}
	})

	t.Run("project membership, usernames and org presence", func(t *testing.T) {
		project, org, _ := setup(t)
		username := "contract-" + uuid.NewString() + "@example.com"
		inProject := fx.NewPrincipal(t, org, project, Principal{Kind: models.MemberUser, Username: username, OrgActive: &active, InProject: true})
		deactivated := fx.NewPrincipal(t, org, project, Principal{Kind: models.MemberIdentity, OrgActive: &inactive})
		viaGroup := fx.NewPrincipal(t, org, project, Principal{Kind: models.MemberIdentity})
		group := fx.NewPrincipal(t, org, project, Principal{Kind: models.MemberGroup, OrgActive: &active})
		fx.AddToGroup(t, models.MemberIdentity, group.ID, viaGroup.ID)

		if ok, err := s.HasProjectMembership(ctx, project, inProject); err != nil || !ok {
			t.Fatalf("HasProjectMembership: %v %v", ok, err)
		}
		if ok, err := s.HasProjectMembership(ctx, project, deactivated); err != nil || ok {
			t.Fatalf("HasProjectMembership of outsider: %v %v", ok, err)
		}
		members, err := s.ProjectUserMembers(ctx, project, []uuid.UUID{inProject.ID, uuid.New()})
		if err != nil || len(members) != 1 || !members[inProject.ID] {
			t.Fatalf("ProjectUserMembers: %v %v", members, err)
		}
		byName, err := s.UserIDsByUsername(ctx, []string{username, "missing@example.com"})
		if err != nil || len(byName) != 1 || byName[username] != inProject.ID {
			t.Fatalf("UserIDsByUsername: %v %v", byName, err)
		}
		checks := []struct {
			ref  models.MemberRef
			want models.OrgPresence
		}{
			{inProject, models.OrgPresence{HasRow: true, RowActive: true, ActiveAccess: true}},
			{deactivated, models.OrgPresence{HasRow: true}},
			{viaGroup, models.OrgPresence{ActiveAccess: true}},
			{models.MemberRef{Kind: models.MemberGroup, ID: uuid.New()}, models.OrgPresence{}},
		}
		for _, c := range checks {
			got, err := s.OrgPresence(ctx, org, c.ref)
			if err != nil || got != c.want {
				t.Fatalf("OrgPresence(%s) = %+v %v, want %+v", c.ref, got, err, c.want)
			}
		}
		err = fx.Tx.Run(ctx, func(ctx context.Context, st store.Store, _ *pgtx.Tx) error {
			return st.LockOrgAccess(ctx, org, inProject.ID)
		})
		if err != nil {
			t.Fatalf("LockOrgAccess: %v", err)
		}
	})

	t.Run("group members and actor details", func(t *testing.T) {
		project, org, _ := setup(t)
		group := fx.NewPrincipal(t, org, project, Principal{Kind: models.MemberGroup, OrgActive: &active})
		user := fx.NewPrincipal(t, org, project, Principal{Kind: models.MemberUser})
		identity := fx.NewPrincipal(t, org, project, Principal{Kind: models.MemberIdentity})
		fx.AddToGroup(t, models.MemberUser, group.ID, user.ID)
		fx.AddToGroup(t, models.MemberIdentity, group.ID, identity.ID)

		users, err := s.GroupMembers(ctx, models.MemberUser, []uuid.UUID{group.ID})
		if err != nil || len(users) != 1 || users[0] != (models.GroupMember{GroupID: group.ID, MemberID: user.ID}) {
			t.Fatalf("GroupMembers(user): %+v %v", users, err)
		}
		identities, err := s.GroupMembers(ctx, models.MemberIdentity, []uuid.UUID{group.ID})
		if err != nil || len(identities) != 1 || identities[0].MemberID != identity.ID {
			t.Fatalf("GroupMembers(identity): %+v %v", identities, err)
		}
		details, err := s.ActorDetails(ctx, models.MemberIdentity, []uuid.UUID{identity.ID, uuid.New()})
		if err != nil || len(details) != 1 || details[identity.ID] == nil || details[identity.ID].Name == nil {
			t.Fatalf("ActorDetails(identity): %+v %v", details, err)
		}
		details, err = s.ActorDetails(ctx, models.MemberUser, []uuid.UUID{user.ID})
		if err != nil || details[user.ID] == nil || details[user.ID].Username == nil {
			t.Fatalf("ActorDetails(user): %+v %v", details, err)
		}
	})
}
