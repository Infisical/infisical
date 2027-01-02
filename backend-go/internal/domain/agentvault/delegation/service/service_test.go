package service_test

import (
	"context"
	"errors"
	"io"
	"log/slog"
	"strings"
	"testing"

	"github.com/google/uuid"

	avmodels "github.com/infisical/api/internal/domain/agentvault/agentvault/models"
	avservice "github.com/infisical/api/internal/domain/agentvault/agentvault/service"
	"github.com/infisical/api/internal/domain/agentvault/delegation/models"
	"github.com/infisical/api/internal/domain/agentvault/delegation/service"
	"github.com/infisical/api/internal/domain/agentvault/delegation/store"
	dt "github.com/infisical/api/internal/domain/agentvault/delegation/testing"
	member "github.com/infisical/api/internal/domain/agentvault/member/models"
	memberstore "github.com/infisical/api/internal/domain/agentvault/member/store"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/permission/casl"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

type access struct{ admin bool }

func (a access) GetPermission(context.Context, *auth.Identity, string) (*avservice.Permission, error) {
	ability, err := casl.NewAbility(avmodels.RulesFor(a.admin))
	if err != nil {
		return nil, err
	}
	return &avservice.Permission{Rules: ability}, nil
}

type reaches map[string]avmodels.Reach

func (r reaches) ReachOf(_ context.Context, _ *auth.Identity, _ string, _ auth.ActorType, id string) (avmodels.Reach, error) {
	if reach, ok := r[id]; ok {
		return reach, nil
	}
	return avmodels.HeldGrants(nil, nil), nil
}

type candidates struct{ asked []memberstore.ListFilter }

func (c *candidates) ListMembers(_ context.Context, f memberstore.ListFilter) ([]member.Member, int, error) {
	c.asked = append(c.asked, f)
	return []member.Member{}, 0, nil
}

type fixture struct {
	svc                               *service.Service
	fake                              *dt.FakeStore
	reaches                           reaches
	candidates                        *candidates
	caller                            *auth.Identity
	org, project, bot, ana, ben, devs string
	bundle, github                    string
}

func newFixture(t *testing.T, admin bool) *fixture {
	t.Helper()
	fake := dt.NewFakeStore()
	f := &fixture{fake: fake, reaches: reaches{}, candidates: &candidates{}}
	f.org, f.project = fake.Scope(t)
	f.bot = fake.Actor(t, f.org, dt.KindIdentity, "bot")
	f.ana = fake.Actor(t, f.org, dt.KindUser, "ana")
	f.ben = fake.Actor(t, f.org, dt.KindUser, "ben")
	f.devs = fake.Actor(t, f.org, dt.KindGroup, "devs")
	fake.AddToProject(t, f.org, f.project, dt.KindIdentity, f.bot, "member")
	fake.AddToProject(t, f.org, f.project, dt.KindUser, f.ana, "member")
	fake.AddToProject(t, f.org, f.project, dt.KindGroup, f.devs, "member")
	f.bundle = fake.Bundle(t, f.project, "engineering")
	f.github = fake.Service(t, f.project, "github", f.bundle)
	f.svc = service.New(context.Background(), slog.New(slog.NewTextHandler(io.Discard, nil)), &service.Deps{
		Delegations: fake, Tx: pgtx.NewInMemoryRunner(service.Stores{Delegations: fake}, fake.Snapshot),
		Access: access{admin: admin}, Reaches: f.reaches, Candidates: f.candidates,
	})
	f.caller = &auth.Identity{OrgID: uuid.New(), Actor: auth.ActorTypeUser, ActorID: uuid.New()}
	return f
}

func (f *fixture) target() service.Target {
	return service.Target{ProjectID: f.project, IdentityID: f.bot}
}

func (f *fixture) views(t *testing.T) []models.View {
	t.Helper()
	views, _, err := f.fake.FindViews(context.Background(), f.project, nil, store.Page{})
	if err != nil {
		t.Fatal(err)
	}
	return views
}

func assertStatus(t *testing.T, err error, status int, message string) {
	t.Helper()
	var appErr *errutil.Error
	if !errors.As(err, &appErr) || appErr.Status != status || !strings.Contains(appErr.Message, message) {
		t.Fatalf("err = %v, want %d containing %q", err, status, message)
	}
}

func TestSetNamesSubjectsAndReplacesThem(t *testing.T) {
	f := newFixture(t, true)
	ctx := context.Background()
	v, err := f.svc.Set(ctx, f.caller, f.target(), models.ScopeSelected, []string{f.ana}, []string{f.devs})
	if err != nil || len(v.Users) != 1 || len(v.Groups) != 1 || v.MachineIdentity.Name != "bot" {
		t.Fatalf("view = %+v, %v", v, err)
	}
	v, err = f.svc.Set(ctx, f.caller, f.target(), models.ScopeSelected, nil, []string{f.devs})
	if err != nil || len(v.Users) != 0 || len(v.Groups) != 1 {
		t.Fatalf("replaced = %+v, %v", v, err)
	}
	v, err = f.svc.Set(ctx, f.caller, f.target(), models.ScopeAllMembers, []string{f.ana}, nil)
	if err != nil || v.Scope != models.ScopeAllMembers || len(v.Users)+len(v.Groups) != 0 {
		t.Fatalf("all members = %+v, %v", v, err)
	}
}

func TestSetRefusesOutsidersAndLeavesNothing(t *testing.T) {
	f := newFixture(t, true)
	ctx := context.Background()
	f.fake.AddToGroup(t, f.devs, f.ben)
	stranger := f.fake.Actor(t, f.org, dt.KindUser, "cy")
	_, err := f.svc.Set(ctx, f.caller, f.target(), models.ScopeSelected, []string{f.ana, f.ben, stranger}, nil)
	assertStatus(t, err, 400, "User(s) '"+f.ben+"' are in this project through a group. Name the group instead, or add them directly under Access Control first. User(s) '"+stranger+"' are not members")
	outsiders := f.fake.Actor(t, f.org, dt.KindGroup, "outsiders")
	_, err = f.svc.Set(ctx, f.caller, f.target(), models.ScopeSelected, nil, []string{outsiders})
	assertStatus(t, err, 400, "Group(s) '"+outsiders+"' are not members of this Agent Vault project.")
	other := f.fake.Actor(t, f.org, dt.KindIdentity, "other")
	_, err = f.svc.Set(ctx, f.caller, service.Target{ProjectID: f.project, IdentityID: other}, models.ScopeAllMembers, nil, nil)
	assertStatus(t, err, 404, "Machine identity with ID '"+other+"' is not a member of this Agent Vault project.")
	if len(f.views(t)) != 0 {
		t.Fatal("a refused save wrote a delegation")
	}
}

func TestMembersCanNotManageDelegations(t *testing.T) {
	f := newFixture(t, false)
	_, err := f.svc.Set(context.Background(), f.caller, f.target(), models.ScopeAllMembers, nil, nil)
	assertStatus(t, err, 403, "")
	_, _, err = f.svc.List(context.Background(), f.caller, f.project, nil, store.Page{})
	assertStatus(t, err, 403, "")
}

func TestAnIdentityReadsItsOwnWithNothingMissing(t *testing.T) {
	f := newFixture(t, false)
	ctx := context.Background()
	admin := newFixture(t, true)
	admin.fake, admin.svc = f.fake, service.New(ctx, slog.New(slog.NewTextHandler(io.Discard, nil)), &service.Deps{
		Delegations: f.fake, Tx: pgtx.NewInMemoryRunner(service.Stores{Delegations: f.fake}, f.fake.Snapshot),
		Access: access{admin: true}, Reaches: f.reaches, Candidates: f.candidates,
	})
	if _, err := admin.svc.Set(ctx, f.caller, f.target(), models.ScopeSelected, []string{f.ana}, nil); err != nil {
		t.Fatal(err)
	}
	self := &auth.Identity{OrgID: f.caller.OrgID, Actor: auth.ActorTypeIdentity, ActorID: uuid.MustParse(f.bot)}
	d, err := f.svc.Get(ctx, self, f.target())
	if err != nil || len(d.Users) != 1 || len(d.UserMissing[0].AccessBundles) != 0 {
		t.Fatalf("detail = %+v, %v", d, err)
	}
	_, err = f.svc.Get(ctx, f.caller, f.target())
	assertStatus(t, err, 403, "")
}

func TestMissingAccessNamesBundlesTheIdentityLacks(t *testing.T) {
	f := newFixture(t, true)
	ctx := context.Background()
	f.reaches[f.ana] = avmodels.Reach{AccessBundles: avmodels.Some([]string{f.bundle}), GrantedServices: avmodels.Some(nil), GrantedSkills: avmodels.Some(nil)}
	v, err := f.svc.Set(ctx, f.caller, f.target(), models.ScopeSelected, []string{f.ana}, []string{f.devs})
	if err != nil {
		t.Fatal(err)
	}
	d, err := f.svc.WithMissingAccess(ctx, f.caller, f.project, *v)
	if err != nil {
		t.Fatal(err)
	}
	if len(d.UserMissing[0].AccessBundles) != 1 || d.UserMissing[0].AccessBundles[0].Name != "engineering" ||
		len(d.UserMissing[0].Services) != 0 || len(d.GroupMissing[0].AccessBundles) != 0 ||
		len(d.Missing.AccessBundles) != 1 {
		t.Fatalf("detail = %+v", d)
	}
	f.reaches[f.bot] = avmodels.EverythingReach()
	if d, _ := f.svc.WithMissingAccess(ctx, f.caller, f.project, *v); len(d.Missing.AccessBundles) != 0 {
		t.Fatalf("an identity reaching everything misses %+v", d.Missing)
	}
}

func TestAddAndRemoveSubjects(t *testing.T) {
	f := newFixture(t, true)
	ctx := context.Background()
	v, changed, err := f.svc.AddSubjects(ctx, f.caller, f.target(), []string{f.ana}, nil)
	if err != nil || !changed || v.Scope != models.ScopeSelected || len(v.Users) != 1 {
		t.Fatalf("added = %+v, %v, %v", v, changed, err)
	}
	if _, changed, _ := f.svc.AddSubjects(ctx, f.caller, f.target(), []string{f.ana}, nil); changed {
		t.Fatal("naming the same user again changed the delegation")
	}
	removal, err := f.svc.RemoveSubjects(ctx, f.caller, f.target(), []string{f.ana}, nil)
	if err != nil || !removal.IsChanged || removal.After != nil || len(removal.Before.Users) != 1 {
		t.Fatalf("removal = %+v, %v", removal, err)
	}
	_, err = f.svc.RemoveSubjects(ctx, f.caller, f.target(), []string{f.ana}, nil)
	assertStatus(t, err, 404, "has no delegation, so it can't act on behalf of users")
}

func TestAllMembersRefusesNamedSubjects(t *testing.T) {
	f := newFixture(t, true)
	ctx := context.Background()
	if _, err := f.svc.Set(ctx, f.caller, f.target(), models.ScopeAllMembers, nil, nil); err != nil {
		t.Fatal(err)
	}
	_, _, err := f.svc.AddSubjects(ctx, f.caller, f.target(), []string{f.ana}, nil)
	assertStatus(t, err, 400, "already acts on behalf of every project member")
	_, err = f.svc.RemoveSubjects(ctx, f.caller, f.target(), []string{f.ana}, nil)
	assertStatus(t, err, 400, "so it names no users or groups to remove")
	if views := f.views(t); len(views) != 1 || views[0].Scope != models.ScopeAllMembers {
		t.Fatalf("views = %+v", views)
	}
}

func TestDeleteAndAvailable(t *testing.T) {
	f := newFixture(t, true)
	ctx := context.Background()
	v, err := f.svc.Set(ctx, f.caller, f.target(), models.ScopeSelected, []string{f.ana}, nil)
	if err != nil {
		t.Fatal(err)
	}
	if _, _, err := f.svc.Available(ctx, f.caller, f.target(), nil, "", 20, 0); err != nil {
		t.Fatal(err)
	}
	if asked := f.candidates.asked[0]; asked.ExcludeDelegationID != v.ID || len(asked.Types) != 2 {
		t.Fatalf("asked = %+v", asked)
	}
	if deleted, err := f.svc.Delete(ctx, f.caller, f.target()); err != nil || deleted.ID != v.ID {
		t.Fatalf("deleted = %+v, %v", deleted, err)
	}
	_, err = f.svc.Delete(ctx, f.caller, f.target())
	assertStatus(t, err, 404, "has no delegation")
}
