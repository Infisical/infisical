package service_test

import (
	"context"
	"errors"
	"io"
	"log/slog"
	"slices"
	"strings"
	"testing"

	"github.com/google/uuid"

	avmodels "github.com/infisical/api/internal/domain/agentvault/agentvault/models"
	avservice "github.com/infisical/api/internal/domain/agentvault/agentvault/service"
	"github.com/infisical/api/internal/domain/agentvault/grant/models"
	"github.com/infisical/api/internal/domain/agentvault/grant/service"
	granttest "github.com/infisical/api/internal/domain/agentvault/grant/testing"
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

type candidates struct{ asked []memberstore.ListFilter }

func (c *candidates) ListMembers(_ context.Context, f memberstore.ListFilter) ([]member.Member, int, error) {
	c.asked = append(c.asked, f)
	return []member.Member{}, 0, nil
}

type names struct{}

func (names) ActorNames(_ context.Context, actors []member.Ref) (map[string]member.Name, error) {
	out := map[string]member.Name{}
	for _, a := range actors {
		out[a.Key()] = member.Name{Name: "name-of-" + a.ID}
	}
	return out, nil
}

type clearCall struct {
	actors     []member.Ref
	serviceIDs []string
}

type values struct{ calls []clearCall }

func (v *values) ClearPersonalValues(_ context.Context, _ string, actors []member.Ref, serviceIDs []string) error {
	v.calls = append(v.calls, clearCall{actors: actors, serviceIDs: serviceIDs})
	return nil
}

type fixture struct {
	svc        *service.Service
	fake       *granttest.FakeStore
	candidates *candidates
	values     *values
	caller     *auth.Identity
	org        string
	project    string
	service    string
	skill      string
	ana        string
}

func newFixture(t *testing.T, callerIsAdmin bool) *fixture {
	t.Helper()
	fake := granttest.NewFakeStore()
	orgID := uuid.New()
	_, project := fake.Scope(t)
	f := &fixture{fake: fake, candidates: &candidates{}, values: &values{}, org: orgID.String(), project: project}
	f.ana = fake.OrgActor(t, f.org, member.TypeUser, "ana@example.com")
	fake.AddToProject(t, f.org, project, f.ana, member.RoleMember)
	f.service = fake.Resource(t, project, models.KindService, "github")
	f.skill = fake.Resource(t, project, models.KindSkill, "release-notes")
	f.svc = service.New(context.Background(), slog.New(slog.NewTextHandler(io.Discard, nil)), &service.Deps{
		Grants:     fake,
		Tx:         pgtx.NewInMemoryRunner(service.Stores{Grants: fake, Values: f.values}, fake.Snapshot),
		Access:     access{admin: callerIsAdmin},
		Candidates: f.candidates,
		Names:      names{},
	})
	f.caller = &auth.Identity{OrgID: orgID, Actor: auth.ActorTypeUser, ActorID: uuid.New()}
	return f
}

func (f *fixture) resource(kind models.Kind, id string) service.Resource {
	return service.Resource{ProjectID: f.project, Kind: kind, ID: id}
}

func assertStatus(t *testing.T, err error, status int, message string) {
	t.Helper()
	var appErr *errutil.Error
	if !errors.As(err, &appErr) || appErr.Status != status || !strings.Contains(appErr.Message, message) {
		t.Fatalf("err = %v, want %d containing %q", err, status, message)
	}
}

func TestRefusesNonManagersBeforeTheLookup(t *testing.T) {
	f := newFixture(t, false)
	missing := "66666666-6666-4666-8666-666666666666"
	_, err := f.svc.Add(context.Background(), f.caller, f.resource(models.KindService, missing), []string{f.ana}, nil, nil)
	assertStatus(t, err, 403, "")
	if len(f.fake.Holders(f.service)) != 0 {
		t.Fatal("a refused grant was written")
	}
}

func TestUnknownIDIsNotFoundEchoingIt(t *testing.T) {
	f := newFixture(t, true)
	missing := "66666666-6666-4666-8666-666666666666"
	_, err := f.svc.Add(context.Background(), f.caller, f.resource(models.KindService, missing), []string{f.ana}, nil, nil)
	assertStatus(t, err, 404, "Service with ID '"+missing+"' not found")
	_, err = f.svc.Remove(context.Background(), f.caller, f.resource(models.KindSkill, missing), []string{f.ana}, nil, nil)
	assertStatus(t, err, 404, "Skill with ID '"+missing+"' not found")
	_, err = f.svc.Add(context.Background(), f.caller, f.resource(models.KindSkill, f.service), []string{f.ana}, nil, nil)
	assertStatus(t, err, 404, "Skill with ID '"+f.service+"' not found")
}

func TestGrantWritesOnTheStoredIDWhateverTheCase(t *testing.T) {
	f := newFixture(t, true)
	change, err := f.svc.Add(context.Background(), f.caller, f.resource(models.KindService, strings.ToUpper(f.service)),
		[]string{strings.ToUpper(f.ana), f.ana}, nil, nil)
	if err != nil {
		t.Fatal(err)
	}
	if change.Target.ID != f.service || change.Target.Name != "github" || len(change.Members) != 1 ||
		change.Members[0].ID != f.ana || change.Members[0].Name == nil || change.Members[0].GrantedAt.IsZero() || len(change.Skipped) != 0 {
		t.Fatalf("change = %+v", change)
	}
	if holders := f.fake.Holders(f.service); !slices.Equal(holders, []string{"user:" + f.ana}) {
		t.Fatalf("holders = %v", holders)
	}
}

func TestSomeoneHoldingTheSkillIsSkipped(t *testing.T) {
	f := newFixture(t, true)
	ctx := context.Background()
	if _, err := f.svc.Add(ctx, f.caller, f.resource(models.KindSkill, f.skill), []string{f.ana}, nil, nil); err != nil {
		t.Fatal(err)
	}
	change, err := f.svc.Add(ctx, f.caller, f.resource(models.KindSkill, f.skill), []string{f.ana}, nil, nil)
	if err != nil || len(change.Members) != 0 || len(change.Skipped) != 1 || change.Skipped[0].ID != f.ana {
		t.Fatalf("change = %+v, %v", change, err)
	}
	if len(f.fake.Holders(f.skill)) != 1 {
		t.Fatal("the skill was granted twice")
	}
}

func TestOutsidersAreRefusedAndNothingIsGranted(t *testing.T) {
	f := newFixture(t, true)
	ctx := context.Background()
	outsider := f.fake.OrgActor(t, f.org, member.TypeUser, "cy@example.com")
	_, err := f.svc.Add(ctx, f.caller, f.resource(models.KindService, f.service), []string{f.ana, outsider}, nil, nil)
	assertStatus(t, err, 400, "The user '"+outsider+"' is not a member of this Agent Vault project. Add them under Access Control first.")

	devs := f.fake.OrgActor(t, f.org, member.TypeGroup, "devs")
	f.fake.AddToProject(t, f.org, f.project, devs, member.RoleMember)
	f.fake.AddToGroup(t, devs, outsider)
	_, err = f.svc.Add(ctx, f.caller, f.resource(models.KindService, f.service), []string{f.ana, outsider}, nil, nil)
	assertStatus(t, err, 400, "The user '"+outsider+"' is in this Agent Vault project through a group. Grant the service to the group")
	if len(f.fake.Holders(f.service)) != 0 {
		t.Fatal("a refused batch granted someone")
	}
}

func TestRevokingAServiceClearsItsPersonalValues(t *testing.T) {
	f := newFixture(t, true)
	ctx := context.Background()
	if _, err := f.svc.Add(ctx, f.caller, f.resource(models.KindService, f.service), []string{f.ana}, nil, nil); err != nil {
		t.Fatal(err)
	}
	bot := uuid.NewString()
	change, err := f.svc.Remove(ctx, f.caller, f.resource(models.KindService, f.service), []string{f.ana}, nil, []string{bot})
	if err != nil || len(change.Members) != 1 || change.Members[0].ID != f.ana || len(change.Skipped) != 1 || change.Skipped[0].ID != bot {
		t.Fatalf("change = %+v, %v", change, err)
	}
	if len(f.fake.Holders(f.service)) != 0 {
		t.Fatal("the grant is still held")
	}
	if len(f.values.calls) != 1 || !slices.Equal(f.values.calls[0].serviceIDs, []string{f.service}) ||
		f.values.calls[0].actors[0].ID != f.ana {
		t.Fatalf("clears = %+v", f.values.calls)
	}
}

func TestRevokingASkillTouchesNoPersonalValues(t *testing.T) {
	f := newFixture(t, true)
	ctx := context.Background()
	if _, err := f.svc.Add(ctx, f.caller, f.resource(models.KindSkill, f.skill), []string{f.ana}, nil, nil); err != nil {
		t.Fatal(err)
	}
	if _, err := f.svc.Remove(ctx, f.caller, f.resource(models.KindSkill, f.skill), []string{f.ana}, nil, nil); err != nil {
		t.Fatal(err)
	}
	if len(f.fake.Holders(f.skill)) != 0 || len(f.values.calls) != 0 {
		t.Fatalf("holders = %v, clears = %+v", f.fake.Holders(f.skill), f.values.calls)
	}
}

func TestRefusedRevokeLeavesGrantsInPlace(t *testing.T) {
	f := newFixture(t, true)
	ctx := context.Background()
	if _, err := f.svc.Add(ctx, f.caller, f.resource(models.KindService, f.service), []string{f.ana}, nil, nil); err != nil {
		t.Fatal(err)
	}
	refusing := service.New(ctx, slog.New(slog.NewTextHandler(io.Discard, nil)), &service.Deps{
		Grants: f.fake, Tx: pgtx.NewInMemoryRunner(service.Stores{Grants: f.fake, Values: f.values}, f.fake.Snapshot),
		Access: access{admin: false}, Candidates: f.candidates, Names: names{},
	})
	_, err := refusing.Remove(ctx, f.caller, f.resource(models.KindService, f.service), []string{f.ana}, nil, nil)
	assertStatus(t, err, 403, "")
	if len(f.fake.Holders(f.service)) != 1 || len(f.values.calls) != 0 {
		t.Fatal("a refused revoke changed state")
	}
}

func TestCandidatesLeaveOutHoldersOfThatSkill(t *testing.T) {
	f := newFixture(t, true)
	_, _, err := f.svc.ListAvailable(context.Background(), f.caller, service.ListInput{Resource: f.resource(models.KindSkill, f.skill), Limit: 20})
	if err != nil {
		t.Fatal(err)
	}
	asked := f.candidates.asked
	if len(asked) != 1 || asked[0].ExcludeGrantOn == nil || asked[0].ExcludeGrantOn.ResourceType != avmodels.ResourceTypeSkill ||
		asked[0].ExcludeGrantOn.ResourceID != f.skill || !slices.Equal(asked[0].Types, service.GranteeTypes) {
		t.Fatalf("asked = %+v", asked)
	}
}

func TestListShowsOtherAccess(t *testing.T) {
	f := newFixture(t, true)
	ctx := context.Background()
	devs := f.fake.OrgActor(t, f.org, member.TypeGroup, "devs")
	f.fake.AddToProject(t, f.org, f.project, devs, member.RoleMember)
	f.fake.AddToGroup(t, devs, f.ana)
	bundle := f.fake.Bundle(t, f.project, "engineering", f.service)
	f.fake.GrantBundle(t, f.org, f.project, bundle, devs)
	if _, err := f.svc.Add(ctx, f.caller, f.resource(models.KindService, f.service), []string{f.ana}, []string{devs}, nil); err != nil {
		t.Fatal(err)
	}
	listed, total, err := f.svc.ListMembers(ctx, f.caller, service.ListInput{Resource: f.resource(models.KindService, f.service), Limit: 20})
	if err != nil || total != 2 {
		t.Fatalf("listed = %+v, %d, %v", listed, total, err)
	}
	ana := listed[0].OtherAccess
	if listed[0].Item.ID != f.ana || ana.IsAdmin || len(ana.AccessBundles) != 1 || len(ana.Groups) != 1 || ana.Groups[0].Name != "devs" {
		t.Fatalf("ana = %+v", listed[0])
	}
}
