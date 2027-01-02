package pkiapplicationtest

import (
	"errors"
	"testing"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/certificates/pkiapplication/models"
	"github.com/infisical/api/internal/domain/certificates/pkiapplication/store"
)

// Fixtures create the rows of other domains the store reads.
type Fixtures struct {
	// NewProject returns a new Certificate Manager project and its organization.
	NewProject func(t *testing.T) (projectID string, orgID uuid.UUID)
	NewProfile func(t *testing.T, projectID, slug string) uuid.UUID
	NewUser    func(t *testing.T) uuid.UUID
	NewGroup   func(t *testing.T, orgID uuid.UUID) uuid.UUID
	// AddOrgMember and AddProjectMember give the actor a direct membership; AddGroupMember puts a
	// user or identity in a group.
	AddOrgMember     func(t *testing.T, orgID uuid.UUID, kind models.MemberKind, actorID uuid.UUID, active bool)
	AddProjectMember func(t *testing.T, orgID uuid.UUID, projectID string, kind models.MemberKind, actorID uuid.UUID)
	AddGroupMember   func(t *testing.T, groupID uuid.UUID, kind models.MemberKind, actorID uuid.UUID)
	// SetProfileCA makes the profile issue from a new certificate authority of the type ("internal" for an
	// internal CA).
	SetProfileCA func(t *testing.T, projectID string, profileID uuid.UUID, caType models.CAType)
}

func newApp(t *testing.T, project, name string, description *string) *models.Application {
	t.Helper()
	app, err := models.NewApplication(project, name, description)
	if err != nil {
		t.Fatal(err)
	}
	return app
}

func ptr(s string) *string { return &s }

// RunStoreContract is the behaviour every store.Store must have.
func RunStoreContract(t *testing.T, s store.Store, fx Fixtures) {
	t.Helper()
	ctx := t.Context()

	t.Run("create then find by id and name", func(t *testing.T) {
		project, _ := fx.NewProject(t)
		created, err := s.Create(ctx, newApp(t, project, "web", ptr("frontend")))
		if err != nil {
			t.Fatal(err)
		}
		rec := created.Record()
		if rec.CreatedAt.IsZero() || rec.Name != "web" || *rec.Description != "frontend" || rec.ProjectID != project {
			t.Fatalf("unexpected created application: %+v", rec)
		}
		if got, err := s.FindByID(ctx, rec.ID); err != nil || got == nil || got.Name() != "web" {
			t.Fatalf("FindByID: %+v %v", got, err)
		}
		if got, err := s.FindByName(ctx, project, "web"); err != nil || got == nil || got.ID() != rec.ID {
			t.Fatalf("FindByName: %+v %v", got, err)
		}
	})

	t.Run("missing rows are nil without error", func(t *testing.T) {
		project, _ := fx.NewProject(t)
		if got, err := s.FindByID(ctx, uuid.New()); got != nil || err != nil {
			t.Fatalf("FindByID: %+v %v", got, err)
		}
		if got, err := s.FindByName(ctx, project, "nope"); got != nil || err != nil {
			t.Fatalf("FindByName: %+v %v", got, err)
		}
		if got, err := s.Save(ctx, newApp(t, project, "never-stored", nil)); got != nil || err != nil {
			t.Fatalf("Save: %+v %v", got, err)
		}
	})

	t.Run("a name is unique per project", func(t *testing.T) {
		project, _ := fx.NewProject(t)
		other, _ := fx.NewProject(t)
		if _, err := s.Create(ctx, newApp(t, project, "dup", nil)); err != nil {
			t.Fatal(err)
		}
		if _, err := s.Create(ctx, newApp(t, project, "dup", nil)); !errors.Is(err, store.ErrNameTaken) {
			t.Fatalf("Create duplicate: %v", err)
		}
		if _, err := s.Create(ctx, newApp(t, other, "dup", nil)); err != nil {
			t.Fatalf("same name in another project: %v", err)
		}
		second, err := s.Create(ctx, newApp(t, project, "second", nil))
		if err != nil {
			t.Fatal(err)
		}
		if err := second.Rename("dup"); err != nil {
			t.Fatal(err)
		}
		if _, err := s.Save(ctx, second); !errors.Is(err, store.ErrNameTaken) {
			t.Fatalf("Save duplicate: %v", err)
		}
	})

	t.Run("save renames and clears the description", func(t *testing.T) {
		project, _ := fx.NewProject(t)
		app, err := s.Create(ctx, newApp(t, project, "old", ptr("text")))
		if err != nil {
			t.Fatal(err)
		}
		_ = app.Rename("new")
		_ = app.Describe(nil)
		saved, err := s.Save(ctx, app)
		if err != nil || saved.Name() != "new" || saved.Record().Description != nil {
			t.Fatalf("Save: %+v %v", saved, err)
		}
	})

	t.Run("list searches, filters, orders and pages with counts", func(t *testing.T) {
		project, _ := fx.NewProject(t)
		var ids []uuid.UUID
		for _, name := range []string{"alpha", "beta", "gamma"} {
			app, err := s.Create(ctx, newApp(t, project, name, ptr("team "+name)))
			if err != nil {
				t.Fatal(err)
			}
			ids = append(ids, app.ID())
		}
		profile := fx.NewProfile(t, project, "p-list")
		if err := s.AttachProfiles(ctx, ids[1], []uuid.UUID{profile}); err != nil {
			t.Fatal(err)
		}
		byName, err := s.List(ctx, project, models.ListFilter{Limit: 20, OrderBy: models.OrderByName, OrderDirection: models.Ascending})
		if err != nil || len(byName) != 3 || byName[0].Application.Name != "alpha" || byName[2].Application.Name != "gamma" {
			t.Fatalf("List by name: %+v %v", byName, err)
		}
		if byName[1].ProfileCount != 1 || byName[0].ProfileCount != 0 {
			t.Fatalf("profile counts: %+v", byName)
		}
		newest, err := s.List(ctx, project, models.ListFilter{Limit: 1, Offset: 0, OrderBy: models.OrderByCreatedAt, OrderDirection: models.Descending})
		if err != nil || len(newest) != 1 || newest[0].Application.Name != "gamma" {
			t.Fatalf("List newest: %+v %v", newest, err)
		}
		paged, err := s.List(ctx, project, models.ListFilter{Limit: 1, Offset: 1, OrderBy: models.OrderByName, OrderDirection: models.Descending})
		if err != nil || len(paged) != 1 || paged[0].Application.Name != "beta" {
			t.Fatalf("List page: %+v %v", paged, err)
		}
		searched, err := s.List(ctx, project, models.ListFilter{Limit: 20, Search: "TEAM GAM", OrderBy: models.OrderByName})
		if err != nil || len(searched) != 1 || searched[0].Application.Name != "gamma" {
			t.Fatalf("List search: %+v %v", searched, err)
		}
		if n, err := s.Count(ctx, project, "team", nil); err != nil || n != 3 {
			t.Fatalf("Count: %d %v", n, err)
		}
		if n, err := s.Count(ctx, project, "", ids[:2]); err != nil || n != 2 {
			t.Fatalf("Count ids: %d %v", n, err)
		}
		if n, err := s.Count(ctx, project, "", []uuid.UUID{}); err != nil || n != 0 {
			t.Fatalf("Count no ids: %d %v", n, err)
		}
		filtered, err := s.List(ctx, project, models.ListFilter{Limit: 20, ApplicationIDs: []uuid.UUID{ids[2]}, OrderBy: models.OrderByName})
		if err != nil || len(filtered) != 1 || filtered[0].Application.ID != ids[2] {
			t.Fatalf("List ids: %+v %v", filtered, err)
		}
	})

	t.Run("profiles attach, list newest first, and detach", func(t *testing.T) {
		project, _ := fx.NewProject(t)
		other, _ := fx.NewProject(t)
		first := fx.NewProfile(t, project, "first")
		second := fx.NewProfile(t, project, "second")
		foreign := fx.NewProfile(t, other, "foreign")
		found, err := s.FindProjectProfiles(ctx, project, []uuid.UUID{first, foreign, second})
		if err != nil || len(found) != 2 {
			t.Fatalf("FindProjectProfiles: %+v %v", found, err)
		}
		app, err := s.Create(ctx, newApp(t, project, "with-profiles", nil))
		if err != nil {
			t.Fatal(err)
		}
		if err := s.AttachProfiles(ctx, app.ID(), []uuid.UUID{first}); err != nil {
			t.Fatal(err)
		}
		if err := s.AttachProfiles(ctx, app.ID(), []uuid.UUID{second}); err != nil {
			t.Fatal(err)
		}
		profiles, err := s.ListProfiles(ctx, app.ID())
		if err != nil || len(profiles) != 2 || profiles[0].ProfileSlug != "second" || profiles[1].ProfileID != first {
			t.Fatalf("ListProfiles: %+v %v", profiles, err)
		}
		if has, err := s.HasProfile(ctx, app.ID(), first); err != nil || !has {
			t.Fatalf("HasProfile: %v %v", has, err)
		}
		if err := s.DetachProfile(ctx, app.ID(), first); err != nil {
			t.Fatal(err)
		}
		if has, err := s.HasProfile(ctx, app.ID(), first); err != nil || has {
			t.Fatalf("HasProfile after detach: %v %v", has, err)
		}
	})

	t.Run("enrollment configs are created, changed, read and removed", func(t *testing.T) {
		runEnrollmentContract(t, s, fx)
	})

	t.Run("the creator membership counts and is removed with the application", func(t *testing.T) {
		project, org := fx.NewProject(t)
		user := fx.NewUser(t)
		app, err := s.Create(ctx, newApp(t, project, "members", nil))
		if err != nil {
			t.Fatal(err)
		}
		if err := s.AddCreatorMembership(ctx, store.CreatorMembership{
			OrgID: org, ProjectID: project, ApplicationID: app.ID(), ActorKind: store.ActorUser, ActorID: user,
		}); err != nil {
			t.Fatal(err)
		}
		ids, err := s.MemberApplicationIDs(ctx, project, store.ActorUser, user)
		if err != nil || len(ids) != 1 || ids[0] != app.ID() {
			t.Fatalf("MemberApplicationIDs: %v %v", ids, err)
		}
		if ids, _ := s.MemberApplicationIDs(ctx, project, store.ActorIdentity, user); len(ids) != 0 {
			t.Fatalf("identity sees user memberships: %v", ids)
		}
		listed, err := s.List(ctx, project, models.ListFilter{Limit: 20, OrderBy: models.OrderByName})
		if err != nil || len(listed) != 1 || listed[0].MemberCount != 1 {
			t.Fatalf("member count: %+v %v", listed, err)
		}
		if err := s.DeleteMemberships(ctx, app.ID()); err != nil {
			t.Fatal(err)
		}
		if ids, _ := s.MemberApplicationIDs(ctx, project, store.ActorUser, user); len(ids) != 0 {
			t.Fatalf("memberships left: %v", ids)
		}
	})

	t.Run("live ids, org tree count and delete", func(t *testing.T) {
		project, org := fx.NewProject(t)
		app, err := s.Create(ctx, newApp(t, project, "doomed", nil))
		if err != nil {
			t.Fatal(err)
		}
		if n, err := s.CountInOrgTree(ctx, org); err != nil || n != 1 {
			t.Fatalf("CountInOrgTree: %d %v", n, err)
		}
		live, err := s.FindLiveIDs(ctx, project, []string{app.ID().String(), uuid.NewString()})
		if err != nil || len(live) != 1 || live[0] != app.ID().String() {
			t.Fatalf("FindLiveIDs: %v %v", live, err)
		}
		if err := s.LockByID(ctx, app.ID()); err != nil {
			t.Fatal(err)
		}
		if err := s.Delete(ctx, app.ID()); err != nil {
			t.Fatal(err)
		}
		if got, _ := s.FindByID(ctx, app.ID()); got != nil {
			t.Fatalf("still there: %+v", got)
		}
		if n, _ := s.CountInOrgTree(ctx, org); n != 0 {
			t.Fatalf("CountInOrgTree after delete: %d", n)
		}
	})

	t.Run("application members", func(t *testing.T) {
		project, org := fx.NewProject(t)
		app, err := s.Create(ctx, newApp(t, project, "members", nil))
		if err != nil {
			t.Fatal(err)
		}
		user, viaGroup, outsider := fx.NewUser(t), fx.NewUser(t), fx.NewUser(t)
		group := fx.NewGroup(t, org)
		fx.AddOrgMember(t, org, models.MemberUser, user, true)
		fx.AddOrgMember(t, org, models.MemberUser, outsider, false)
		fx.AddOrgMember(t, org, models.MemberGroup, group, true)
		fx.AddGroupMember(t, group, models.MemberUser, viaGroup)
		fx.AddProjectMember(t, org, project, models.MemberUser, user)
		fx.AddProjectMember(t, org, project, models.MemberGroup, group)

		presence := map[uuid.UUID]models.OrgPresence{user: models.InOrg, viaGroup: models.InOrg, outsider: models.DeactivatedInOrg, uuid.New(): models.NotInOrg}
		for id, want := range presence {
			if got, err := s.OrgPresence(ctx, org, models.MemberUser, id); err != nil || got != want {
				t.Fatalf("OrgPresence(%s): %v %v, want %v", id, got, err, want)
			}
		}
		if got, err := s.OrgPresence(ctx, org, models.MemberGroup, group); err != nil || got != models.InOrg {
			t.Fatalf("OrgPresence(group): %v %v", got, err)
		}
		inProject, err := s.ProjectMembers(ctx, project, models.MemberUser, []uuid.UUID{user, viaGroup, outsider})
		if err != nil || !inProject[user] || !inProject[viaGroup] || inProject[outsider] {
			t.Fatalf("ProjectMembers: %v %v", inProject, err)
		}
		if err := s.LockOrgAccess(ctx, org, []uuid.UUID{user}); err != nil {
			t.Fatal(err)
		}

		added, err := s.AddMember(ctx, models.NewMember{OrgID: org, ProjectID: project, ApplicationID: app.ID(), Kind: models.MemberUser, ActorID: user, Role: models.RoleOperator})
		if err != nil {
			t.Fatal(err)
		}
		if added.Role != models.RoleOperator || added.Kind != models.MemberUser || added.ActorID != user || added.ApplicationID != app.ID() {
			t.Fatalf("AddMember: %+v", added)
		}
		if _, err := s.AddMember(ctx, models.NewMember{OrgID: org, ProjectID: project, ApplicationID: app.ID(), Kind: models.MemberGroup, ActorID: group, Role: models.RoleAuditor}); err != nil {
			t.Fatal(err)
		}
		if n, err := s.CountActiveMembers(ctx, app.ID()); err != nil || n != 2 {
			t.Fatalf("CountActiveMembers: %d %v", n, err)
		}
		userKind := models.MemberUser
		if members, err := s.ListMembers(ctx, project, app.ID(), &userKind); err != nil || len(members) != 1 || members[0].MembershipID != added.MembershipID {
			t.Fatalf("ListMembers(user): %+v %v", members, err)
		}
		if members, err := s.ListMembers(ctx, project, app.ID(), nil); err != nil || len(members) != 2 {
			t.Fatalf("ListMembers: %+v %v", members, err)
		}
		if got, err := s.FindMember(ctx, project, app.ID(), models.MemberUser, outsider); got != nil || err != nil {
			t.Fatalf("FindMember(missing): %+v %v", got, err)
		}
		updated, err := s.SetMemberRole(ctx, added.MembershipID, models.RoleAdmin)
		if err != nil || updated.Role != models.RoleAdmin {
			t.Fatalf("SetMemberRole: %+v %v", updated, err)
		}
		if got, err := s.FindMember(ctx, project, app.ID(), models.MemberUser, user); err != nil || got == nil || got.Role != models.RoleAdmin {
			t.Fatalf("FindMember: %+v %v", got, err)
		}
		if err := s.RemoveMember(ctx, added.MembershipID); err != nil {
			t.Fatal(err)
		}
		if got, _ := s.FindMember(ctx, project, app.ID(), models.MemberUser, user); got != nil {
			t.Fatalf("removed member still found: %+v", got)
		}
		if n, _ := s.CountActiveMembers(ctx, app.ID()); n != 1 {
			t.Fatalf("CountActiveMembers after remove: %d", n)
		}
	})
}
