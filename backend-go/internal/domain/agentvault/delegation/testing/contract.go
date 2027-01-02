package delegationtest

import (
	"context"
	"testing"

	avmodels "github.com/infisical/api/internal/domain/agentvault/agentvault/models"
	"github.com/infisical/api/internal/domain/agentvault/delegation/models"
	"github.com/infisical/api/internal/domain/agentvault/delegation/store"
)

// TB is the part of testing.TB fixtures use.
type TB interface {
	Helper()
	Fatalf(format string, args ...any)
}

// Kind is the kind of org actor a fixture adds.
type Kind string

const (
	KindUser     Kind = "user"
	KindGroup    Kind = "group"
	KindIdentity Kind = "identity"
)

// Fixtures seed the rows a delegation store reads but does not own.
type Fixtures interface {
	// Scope returns a new org and an Agent Vault project in it.
	Scope(t TB) (orgID, projectID string)
	// Actor adds an active org member; a user's name is its username and email.
	Actor(t TB, orgID string, kind Kind, name string) string
	AddToProject(t TB, orgID, projectID string, kind Kind, actorID, role string)
	AddToGroup(t TB, groupID, userID string)
	Bundle(t TB, projectID, name string) string
	// Service adds a service, in the bundle unless bundleID is empty.
	Service(t TB, projectID, name, bundleID string) string
	GrantGroup(t TB, orgID, projectID, resourceType, resourceID, groupID string)
}

// RunStoreContract checks behavior every Store must share.
func RunStoreContract(t *testing.T, s store.Store, fx Fixtures) {
	ctx := context.Background()
	org, project := fx.Scope(t)
	bot := fx.Actor(t, org, KindIdentity, "bot")
	stranger := fx.Actor(t, org, KindIdentity, "stranger")
	ana := fx.Actor(t, org, KindUser, "ana-"+project+"@example.com")
	ben := fx.Actor(t, org, KindUser, "ben-"+project+"@example.com")
	devs := fx.Actor(t, org, KindGroup, "devs")
	admins := fx.Actor(t, org, KindGroup, "admins")
	outsiders := fx.Actor(t, org, KindGroup, "outsiders")
	fx.AddToProject(t, org, project, KindIdentity, bot, "member")
	fx.AddToProject(t, org, project, KindUser, ana, "member")
	fx.AddToProject(t, org, project, KindGroup, devs, "member")
	fx.AddToProject(t, org, project, KindGroup, admins, "admin")
	fx.AddToGroup(t, devs, ben)
	bundle := fx.Bundle(t, project, "engineering")
	github := fx.Service(t, project, "github", bundle)
	linear := fx.Service(t, project, "linear", "")
	fx.GrantGroup(t, org, project, avmodels.ResourceTypeService, linear, devs)

	var row *models.Row
	t.Run("a save locks memberships and writes the delegation", func(t *testing.T) {
		locked, err := s.LockMemberships(ctx, project, bot, []string{ana, ben}, []string{devs, outsiders})
		if err != nil || len(locked) != 3 {
			t.Fatalf("locked = %+v, %v", locked, err)
		}
		identity, ok := models.IdentityMembership(locked, bot)
		if !ok || len(models.Naming(locked, []string{ana}, []string{devs})) != 2 {
			t.Fatalf("identity = %+v, %v", identity, ok)
		}
		if via, err := s.UsersInProjectThroughGroup(ctx, project, []string{ana, ben}); err != nil || !via[ben] || via[ana] {
			t.Fatalf("via = %v, %v", via, err)
		}
		if id, _ := s.IdentityMembershipID(ctx, project, bot); id != identity.ID {
			t.Fatalf("identity membership = %q", id)
		}
		if id, _ := s.IdentityMembershipID(ctx, project, stranger); id != "" {
			t.Fatalf("stranger membership = %q", id)
		}
		if found, _ := s.LockForIdentity(ctx, project, bot); found != nil {
			t.Fatal("a delegation exists before any save")
		}
		if row, err = s.UpsertScope(ctx, project, bot, identity.ID, models.ScopeSelected); err != nil || row.Scope != models.ScopeSelected {
			t.Fatalf("row = %+v, %v", row, err)
		}
		if found, _ := s.FindForIdentity(ctx, project, bot); found != nil {
			t.Fatal("a selected delegation naming no one was found")
		}
		if err := s.InsertSelectedIfMissing(ctx, project, bot, identity.ID); err != nil {
			t.Fatal(err)
		}
		added, err := s.InsertSubjects(ctx, row.ID, models.Naming(locked, []string{ana}, []string{devs}))
		if err != nil || added != 2 {
			t.Fatalf("added = %d, %v", added, err)
		}
		if again, _ := s.InsertSubjects(ctx, row.ID, models.Naming(locked, []string{ana}, nil)); again != 0 {
			t.Fatalf("named twice = %d", again)
		}
		if err := s.MarkChanged(ctx, row.ID); err != nil {
			t.Fatal(err)
		}
	})

	t.Run("views list who is named", func(t *testing.T) {
		views, total, err := s.FindViews(ctx, project, nil, store.Page{Limit: 10})
		if err != nil || total != 1 || len(views) != 1 {
			t.Fatalf("views = %+v, %d, %v", views, total, err)
		}
		v := views[0]
		if v.MachineIdentity.ID != bot || v.MachineIdentity.Name != "bot" || len(v.Users) != 1 || v.Users[0].ID != ana ||
			v.Users[0].Email == nil || len(v.Groups) != 1 || v.Groups[0].Name != "devs" {
			t.Fatalf("view = %+v", v)
		}
		if views, total, _ := s.FindViews(ctx, project, []string{stranger}, store.Page{}); total != 0 || len(views) != 0 {
			t.Fatalf("stranger views = %+v", views)
		}
		if found, _ := s.FindForIdentity(ctx, project, bot); found == nil || found.ID != row.ID {
			t.Fatalf("found = %+v", found)
		}
		subjects, err := s.SubjectMembershipIDs(ctx, row.ID)
		if err != nil || len(subjects) != 2 {
			t.Fatalf("subjects = %v, %v", subjects, err)
		}
	})

	t.Run("reads the catalog and what groups reach", func(t *testing.T) {
		c, err := s.Catalog(ctx, project)
		if err != nil || len(c.Bundles) != 1 || len(c.Services) != 2 || c.Services[0].Name != "github" ||
			len(c.ServiceBundles[github]) != 1 || len(c.ServiceBundles[linear]) != 0 {
			t.Fatalf("catalog = %+v, %v", c, err)
		}
		reaches, err := s.GroupReaches(ctx, project, []string{devs, admins, outsiders})
		if err != nil {
			t.Fatal(err)
		}
		if r := reaches[devs]; r.AccessBundles.All || !r.GrantedServices.Contains(linear) || r.GrantedServices.Contains(github) {
			t.Fatalf("devs = %+v", r)
		}
		if !reaches[admins].AccessBundles.All || !reaches[outsiders].ReachesNothing() {
			t.Fatalf("reaches = %+v", reaches)
		}
	})

	t.Run("removes subjects and deletes", func(t *testing.T) {
		if removed, err := s.RemoveSubjectsByActors(ctx, row.ID, []string{ana}, []string{devs}); err != nil || removed != 2 {
			t.Fatalf("removed = %d, %v", removed, err)
		}
		if views, _, _ := s.FindViews(ctx, project, nil, store.Page{}); len(views) != 0 {
			t.Fatalf("an emptied delegation is still listed: %+v", views)
		}
		if err := s.DeleteIfNamesNoOne(ctx, project, bot); err != nil {
			t.Fatal(err)
		}
		if found, _ := s.LockForIdentity(ctx, project, bot); found != nil {
			t.Fatal("the emptied delegation was kept")
		}
		identity, _ := s.IdentityMembershipID(ctx, project, bot)
		all, err := s.UpsertScope(ctx, project, bot, identity, models.ScopeAllMembers)
		if err != nil {
			t.Fatal(err)
		}
		if found, _ := s.FindForIdentity(ctx, project, bot); found == nil || found.Scope != models.ScopeAllMembers {
			t.Fatalf("all members = %+v", found)
		}
		if ok, err := s.Delete(ctx, all.ID); err != nil || !ok {
			t.Fatalf("delete = %v, %v", ok, err)
		}
		if ok, _ := s.Delete(ctx, all.ID); ok {
			t.Fatal("a second delete removed something")
		}
	})
}
