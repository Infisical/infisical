package granttest

import (
	"context"
	"errors"
	"testing"

	"github.com/infisical/api/internal/domain/agentvault/grant/models"
	"github.com/infisical/api/internal/domain/agentvault/grant/store"
	member "github.com/infisical/api/internal/domain/agentvault/member/models"
)

// TB is the part of testing.TB fixtures use.
type TB interface {
	Helper()
	Fatalf(format string, args ...any)
}

// Fixtures seed the rows a grant store reads but does not own.
type Fixtures interface {
	// Scope returns a new org and an Agent Vault project in it.
	Scope(t TB) (orgID, projectID string)
	// OrgActor adds an active org member; a user's name is its username and email.
	OrgActor(t TB, orgID string, kind member.Type, name string) string
	AddToProject(t TB, orgID, projectID, actorID, role string)
	AddToGroup(t TB, groupID, actorID string)
	// Resource adds a service or skill to the project.
	Resource(t TB, projectID string, kind models.Kind, name string) string
	// Bundle adds an access bundle holding the resource.
	Bundle(t TB, projectID, name, resourceID string) string
	GrantBundle(t TB, orgID, projectID, bundleID, actorID string)
}

// RunStoreContract checks behavior every Store must share.
func RunStoreContract(t *testing.T, s store.Store, fx Fixtures) {
	ctx := context.Background()
	org, project := fx.Scope(t)
	_, elsewhere := fx.Scope(t)
	ana := fx.OrgActor(t, org, member.TypeUser, "ana-"+project+"@example.com")
	ben := fx.OrgActor(t, org, member.TypeUser, "ben-"+project+"@example.com")
	outsider := fx.OrgActor(t, org, member.TypeUser, "cy-"+project+"@example.com")
	devs := fx.OrgActor(t, org, member.TypeGroup, "devs")
	bot := fx.OrgActor(t, org, member.TypeMachineIdentity, "bot")
	fx.AddToProject(t, org, project, ana, member.RoleMember)
	fx.AddToProject(t, org, project, devs, member.RoleAdmin)
	fx.AddToProject(t, org, project, bot, member.RoleMember)
	fx.AddToGroup(t, devs, ben)
	service := fx.Resource(t, project, models.KindService, "github")
	skill := fx.Resource(t, project, models.KindSkill, "release-notes")
	fx.Resource(t, elsewhere, models.KindService, "gitlab")
	bundle := fx.Bundle(t, project, "engineering", service)
	fx.GrantBundle(t, org, project, bundle, devs)
	anaRef := member.Ref{Type: member.TypeUser, ID: ana}
	benRef := member.Ref{Type: member.TypeUser, ID: ben}
	devsRef := member.Ref{Type: member.TypeGroup, ID: devs}
	botRef := member.Ref{Type: member.TypeMachineIdentity, ID: bot}

	t.Run("finds and locks the project's own services and skills only", func(t *testing.T) {
		if found, err := s.FindTarget(ctx, models.KindService, project, service); err != nil || found == nil || found.Name != "github" {
			t.Fatalf("service = %+v, %v", found, err)
		}
		if found, _ := s.FindTarget(ctx, models.KindSkill, project, service); found != nil {
			t.Fatal("a service was found as a skill")
		}
		if found, _ := s.FindTarget(ctx, models.KindService, elsewhere, service); found != nil {
			t.Fatal("another project's service was found")
		}
		if ok, err := s.LockTarget(ctx, models.KindSkill, project, skill); err != nil || !ok {
			t.Fatalf("lock = %v, %v", ok, err)
		}
		if ok, _ := s.LockTarget(ctx, models.KindSkill, elsewhere, skill); ok {
			t.Fatal("locked another project's skill")
		}
	})

	t.Run("tells members from outsiders and those in through a group", func(t *testing.T) {
		outsiderRef := member.Ref{Type: member.TypeUser, ID: outsider}
		found, err := s.ProjectMembers(ctx, project, []member.Ref{anaRef, benRef, devsRef, botRef, outsiderRef})
		if err != nil || len(found) != 3 || !found[anaRef.Key()] || !found[devsRef.Key()] || !found[botRef.Key()] {
			t.Fatalf("members = %v, %v", found, err)
		}
		if via, err := s.InProjectThroughGroup(ctx, project, benRef); err != nil || !via {
			t.Fatalf("ben through devs = %v, %v", via, err)
		}
		if via, _ := s.InProjectThroughGroup(ctx, project, outsiderRef); via {
			t.Fatal("an outsider is in through a group")
		}
		locked, err := s.LockProjectMemberships(ctx, project, []member.Ref{anaRef, outsiderRef})
		if err != nil || len(locked) != 1 || !locked[anaRef.Key()] {
			t.Fatalf("locked = %v, %v", locked, err)
		}
	})

	t.Run("grants, lists and revokes", func(t *testing.T) {
		created, err := s.CreateGrants(ctx, org, project, models.KindService, service, []member.Ref{anaRef, devsRef})
		if err != nil || len(created) != 2 || created[0].Actor != anaRef || created[0].MembershipID == "" {
			t.Fatalf("created = %+v, %v", created, err)
		}
		if _, err := s.CreateGrants(ctx, org, project, models.KindService, service, []member.Ref{anaRef}); !errors.Is(err, store.ErrAlreadyGranted) {
			t.Fatalf("second grant = %v", err)
		}
		if all, _ := s.FindGrants(ctx, models.KindService, project, service, nil); len(all) != 2 {
			t.Fatalf("grants = %+v", all)
		}
		if none, _ := s.FindGrants(ctx, models.KindSkill, project, service, nil); len(none) != 0 {
			t.Fatalf("skill grants = %+v", none)
		}
		held, err := s.FindGrants(ctx, models.KindService, project, service, []member.Ref{anaRef, botRef})
		if err != nil || len(held) != 1 || held[0].Actor != anaRef {
			t.Fatalf("held = %+v, %v", held, err)
		}
		filter := store.ListFilter{ProjectID: project, OrgID: org, Kind: models.KindService, ResourceID: service, Limit: 20}
		listed, total, err := s.ListGrantees(ctx, filter)
		if err != nil || total != 2 || listed[0].ID != ana || listed[0].Username == "" || listed[1].Name != "devs" {
			t.Fatalf("listed = %+v, %d, %v", listed, total, err)
		}
		groups := member.TypeGroup
		filter.Type = &groups
		if listed, total, _ := s.ListGrantees(ctx, filter); total != 1 || listed[0].ID != devs {
			t.Fatalf("groups = %+v", listed)
		}
		filter.Type, filter.Search = nil, "ANA-"
		if _, total, _ := s.ListGrantees(ctx, filter); total != 1 {
			t.Fatalf("search = %d", total)
		}
		if err := s.DeleteGrants(ctx, []string{held[0].MembershipID}); err != nil {
			t.Fatal(err)
		}
		if left, _ := s.FindGrants(ctx, models.KindService, project, service, nil); len(left) != 1 || left[0].Actor != devsRef {
			t.Fatalf("left = %+v", left)
		}
	})

	t.Run("reads the other ways members reach the resource", func(t *testing.T) {
		facts, err := s.AccessFacts(ctx, models.KindService, project, service, []member.Ref{anaRef, benRef, devsRef})
		if err != nil {
			t.Fatal(err)
		}
		ben := facts.For(benRef)
		if !ben.IsAdmin || len(ben.AccessBundles) != 1 || ben.AccessBundles[0].Name != "engineering" ||
			len(ben.Groups) != 1 || ben.Groups[0].Name != "devs" {
			t.Fatalf("ben = %+v", ben)
		}
		if ana := facts.For(anaRef); ana.IsAdmin || len(ana.AccessBundles) != 0 || len(ana.Groups) != 0 {
			t.Fatalf("ana = %+v", ana)
		}
		if devs := facts.For(devsRef); !devs.IsAdmin || len(devs.AccessBundles) != 1 || len(devs.Groups) != 0 {
			t.Fatalf("devs = %+v", devs)
		}
		skillFacts, err := s.AccessFacts(ctx, models.KindSkill, project, skill, []member.Ref{benRef})
		if err != nil || len(skillFacts.For(benRef).AccessBundles) != 0 || len(skillFacts.For(benRef).Groups) != 0 {
			t.Fatalf("skill = %+v, %v", skillFacts, err)
		}
	})
}
