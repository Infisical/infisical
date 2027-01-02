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
}
