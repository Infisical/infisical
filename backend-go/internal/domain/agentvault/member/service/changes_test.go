package service_test

import (
	"context"
	"errors"
	"io"
	"log/slog"
	"strings"
	"testing"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/agentvault/member/models"
	"github.com/infisical/api/internal/domain/agentvault/member/service"
	"github.com/infisical/api/internal/domain/agentvault/member/store"
	membertest "github.com/infisical/api/internal/domain/agentvault/member/testing"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

type legacyPrivileges struct{}

func (legacyPrivileges) UsesNewPrivilegeSystem(context.Context, uuid.UUID) (bool, error) {
	return false, nil
}

type fixture struct {
	svc     *service.Service
	fake    *membertest.FakeStore
	caller  *auth.Identity
	org     string
	project string
	admin   string
}

func newFixture(t *testing.T, callerIsAdmin bool) *fixture {
	t.Helper()
	fake := membertest.NewFakeStore()
	orgID := uuid.New()
	_, project := fake.Scope(t)
	admin := fake.OrgActor(t, orgID.String(), models.TypeUser, "admin@example.com")
	fake.AddToProject(t, orgID.String(), project, admin, models.RoleAdmin)
	svc := service.New(context.Background(), slog.New(slog.NewTextHandler(io.Discard, nil)), &service.Deps{
		Members:    fake,
		Tx:         pgtx.NewInMemoryRunner(service.Stores{Members: fake}, fake.Snapshot),
		Access:     access{admin: callerIsAdmin},
		Privileges: legacyPrivileges{},
	})
	caller := &auth.Identity{OrgID: orgID, Actor: auth.ActorTypeUser, ActorID: uuid.MustParse(admin)}
	return &fixture{svc: svc, fake: fake, caller: caller, org: orgID.String(), project: project, admin: admin}
}

func (f *fixture) user(t *testing.T, name string) string {
	return f.fake.OrgActor(t, f.org, models.TypeUser, name)
}

func (f *fixture) members(t *testing.T) map[string]string {
	t.Helper()
	list, _, err := f.fake.ListMembers(context.Background(), storeFilter(f.project))
	if err != nil {
		t.Fatal(err)
	}
	out := map[string]string{}
	for _, m := range list {
		out[m.ID] = m.Role
	}
	return out
}

func assertStatus(t *testing.T, err error, status int, message string) {
	t.Helper()
	var appErr *errutil.Error
	if !errors.As(err, &appErr) || appErr.Status != status || !strings.Contains(appErr.Message, message) {
		t.Fatalf("err = %v, want %d containing %q", err, status, message)
	}
}

func sameMembers(t *testing.T, before, after map[string]string) {
	t.Helper()
	if len(before) != len(after) {
		t.Fatalf("members changed: %v -> %v", before, after)
	}
	for id, role := range before {
		if after[id] != role {
			t.Fatalf("members changed: %v -> %v", before, after)
		}
	}
}

func TestAddByIDAndEmailSkipsExistingMembers(t *testing.T) {
	f := newFixture(t, true)
	bob := f.user(t, "bob@example.com")
	carol := f.user(t, "carol@example.com")
	f.fake.RequestAccess(f.project, carol)

	res, err := f.svc.Add(context.Background(), f.caller, f.project, models.RoleMember,
		service.IDs{UserIDs: []string{bob, f.admin}, Emails: []string{"carol@example.com"}})
	if err != nil {
		t.Fatal(err)
	}
	if len(res.Members) != 2 || len(res.Skipped) != 1 || res.Skipped[0].ID != f.admin {
		t.Fatalf("result = %+v", res)
	}
	if res.Members[1].ID != carol || res.Members[1].Role != models.RoleMember || res.Members[1].Name == nil {
		t.Fatalf("carol = %+v", res.Members[1])
	}
	if got := f.members(t); got[bob] != models.RoleMember || got[carol] != models.RoleMember || got[f.admin] != models.RoleAdmin {
		t.Fatalf("members = %v", got)
	}
	if f.fake.AccessRequests[f.project][carol] {
		t.Fatal("carol's access request should be gone")
	}
}

func TestAddRefusesWithoutChangingAnything(t *testing.T) {
	f := newFixture(t, true)
	deactivated := f.user(t, "dave@example.com")
	f.fake.Deactivate(deactivated)
	stranger := uuid.NewString()
	before := f.members(t)

	_, err := f.svc.Add(context.Background(), f.caller, f.project, models.RoleMember, service.IDs{UserIDs: []string{deactivated, stranger}})
	assertStatus(t, err, 400, "'dave@example.com' is deactivated in this organization. Reactivate them before changing their Agent Vault access. '"+stranger+"' is not a member of this organization. Invite them to the organization first.")

	_, err = f.svc.Add(context.Background(), f.caller, f.project, "owner", service.IDs{UserIDs: []string{deactivated}})
	assertStatus(t, err, 400, "Invalid product role 'owner'. Expected: admin, member")

	_, err = f.svc.Add(context.Background(), f.caller, f.project, models.RoleMember, service.IDs{Emails: []string{"nobody@example.com"}})
	assertStatus(t, err, 400, "Cannot add 'nobody@example.com' to this project because they are not a member of this organization. Invite them first.")

	_, err = f.svc.Add(context.Background(), f.caller, f.project, models.RoleMember, service.IDs{GroupIDs: []string{stranger}})
	assertStatus(t, err, 404, "Group(s) '"+stranger+"' not found")
	sameMembers(t, before, f.members(t))
}

func TestAddRefusesAnIdentityScopedToAnotherProject(t *testing.T) {
	f := newFixture(t, true)
	bot := f.fake.OrgActor(t, f.org, models.TypeMachineIdentity, "bot")
	f.fake.IdentityProject[bot] = uuid.NewString()
	_, err := f.svc.Add(context.Background(), f.caller, f.project, models.RoleMember, service.IDs{MachineIdentityIDs: []string{bot}})
	assertStatus(t, err, 400, "belong to another project and cannot be given access to this project")
}

func TestMemberCannotAddOrRemove(t *testing.T) {
	f := newFixture(t, false)
	bob := f.user(t, "bob@example.com")
	before := f.members(t)
	_, err := f.svc.Add(context.Background(), f.caller, f.project, models.RoleMember, service.IDs{UserIDs: []string{bob}})
	assertStatus(t, err, 403, "")
	_, err = f.svc.Remove(context.Background(), f.caller, f.project, service.IDs{UserIDs: []string{f.admin}})
	assertStatus(t, err, 403, "")
	sameMembers(t, before, f.members(t))
}

func TestChangeRole(t *testing.T) {
	f := newFixture(t, true)
	bob := f.user(t, "bob@example.com")
	carol := f.user(t, "carol@example.com")
	f.fake.AddToProject(t, f.org, f.project, bob, models.RoleMember)
	f.fake.AddToProject(t, f.org, f.project, carol, models.RoleAdmin)
	outsider := f.user(t, "erin@example.com")
	carolRef := models.Ref{Type: models.TypeUser, ID: carol}
	f.fake.SavePersonalValue(f.project, carolRef)

	_, err := f.svc.ChangeRole(context.Background(), f.caller, f.project, models.RoleMember, service.IDs{UserIDs: []string{f.admin}})
	assertStatus(t, err, 403, "You cannot change your own role")

	res, err := f.svc.ChangeRole(context.Background(), f.caller, f.project, models.RoleMember, service.IDs{UserIDs: []string{bob, carol, outsider}})
	if err != nil {
		t.Fatal(err)
	}
	if len(res.Members) != 1 || res.Members[0].ID != carol || len(res.Skipped) != 2 {
		t.Fatalf("result = %+v", res)
	}
	if got := f.members(t); got[carol] != models.RoleMember {
		t.Fatalf("members = %v", got)
	}
	if f.fake.PersonalValues[f.project][carolRef.Key()] != 0 {
		t.Fatal("a demoted admin's personal values should be cleared")
	}
}

func TestChangeRoleKeepsTheLastAdmin(t *testing.T) {
	f := newFixture(t, true)
	bot := f.fake.OrgActor(t, f.org, models.TypeMachineIdentity, "bot")
	f.caller = &auth.Identity{OrgID: uuid.MustParse(f.org), Actor: auth.ActorTypeIdentity, ActorID: uuid.MustParse(bot)}
	before := f.members(t)
	_, err := f.svc.ChangeRole(context.Background(), f.caller, f.project, models.RoleMember, service.IDs{UserIDs: []string{f.admin}})
	assertStatus(t, err, 400, "This project must keep at least one admin")
	sameMembers(t, before, f.members(t))
}

func TestRemoveDeletesGrantsAndPersonalValues(t *testing.T) {
	f := newFixture(t, true)
	bob := f.user(t, "bob@example.com")
	f.fake.AddToProject(t, f.org, f.project, bob, models.RoleMember)
	bobRef := models.Ref{Type: models.TypeUser, ID: bob}
	f.fake.Grant(f.project, bobRef)
	f.fake.SavePersonalValue(f.project, bobRef)
	outsider := uuid.NewString()

	res, err := f.svc.Remove(context.Background(), f.caller, f.project, service.IDs{UserIDs: []string{bob, outsider}})
	if err != nil {
		t.Fatal(err)
	}
	if len(res.Members) != 1 || res.Members[0].ID != bob || len(res.Skipped) != 1 || res.Skipped[0].ID != outsider {
		t.Fatalf("result = %+v", res)
	}
	if _, ok := f.members(t)[bob]; ok {
		t.Fatal("bob is still a member")
	}
	if f.fake.Grants[f.project][bobRef.Key()] != 0 || f.fake.PersonalValues[f.project][bobRef.Key()] != 0 {
		t.Fatal("bob's grants and personal values should be gone")
	}
}

func TestRemoveRefusals(t *testing.T) {
	f := newFixture(t, true)
	bot := f.fake.OrgActor(t, f.org, models.TypeMachineIdentity, "bot")
	f.fake.AddToProject(t, f.org, f.project, bot, models.RoleMember)
	f.fake.IdentityProject[bot] = f.project
	before := f.members(t)

	_, err := f.svc.Remove(context.Background(), f.caller, f.project, service.IDs{UserIDs: []string{f.admin}})
	assertStatus(t, err, 403, "You cannot remove your own access")

	_, err = f.svc.Remove(context.Background(), f.caller, f.project, service.IDs{MachineIdentityIDs: []string{bot}})
	assertStatus(t, err, 400, "are managed by Agent Vault. Delete the identity instead of removing its access")

	f.caller = &auth.Identity{OrgID: uuid.MustParse(f.org), Actor: auth.ActorTypeIdentity, ActorID: uuid.MustParse(bot)}
	_, err = f.svc.Remove(context.Background(), f.caller, f.project, service.IDs{UserIDs: []string{f.admin}})
	assertStatus(t, err, 400, "This project must keep at least one admin")
	sameMembers(t, before, f.members(t))
}

func storeFilter(projectID string) store.ListFilter {
	return store.ListFilter{ProjectID: projectID, Types: models.AllTypes, Limit: 100}
}
