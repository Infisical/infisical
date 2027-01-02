package service_test

import (
	"context"
	"errors"
	"io"
	"log/slog"
	"testing"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/platform/group/models"
	"github.com/infisical/api/internal/domain/platform/group/service"
	grouptest "github.com/infisical/api/internal/domain/platform/group/testing"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
)

// permission allows the listed actions and records what was asked.
type permission struct {
	allowed []service.Action
	asked   []service.Action
}

// projectPermission allows reading the groups of the listed projects.
type projectPermission struct {
	readable map[string]bool
}

func (p *projectPermission) AssertGroups(_ context.Context, _ *auth.Identity, projectID string, action service.Action) error {
	if !p.readable[projectID] {
		return errutil.Forbidden("You are not allowed to %s on groups", action)
	}
	return nil
}

func (p *permission) AssertGroups(_ context.Context, _ *auth.Identity, action service.Action) error {
	p.asked = append(p.asked, action)
	for _, a := range p.allowed {
		if a == action {
			return nil
		}
	}
	return errutil.Forbidden("You are not allowed to %s on groups", action)
}

type env struct {
	svc      *service.Service
	store    *grouptest.FakeStore
	perm     *permission
	projects *projectPermission
	org      uuid.UUID
	actor    *auth.Identity
}

func newEnv(t *testing.T) *env {
	t.Helper()
	fake := grouptest.NewFakeStore()
	perm := &permission{allowed: []service.Action{service.ActionRead}}
	projects := &projectPermission{readable: map[string]bool{}}
	org := fake.NewOrg()
	svc := service.New(t.Context(), slog.New(slog.NewTextHandler(io.Discard, nil)), &service.Deps{Store: fake, OrgPermission: perm, ProjectPermission: projects})
	return &env{
		svc: svc, store: fake, perm: perm, projects: projects, org: org,
		actor: &auth.Identity{Actor: auth.ActorTypeUser, ActorID: uuid.New(), OrgID: org, RootOrgID: org},
	}
}

func status(err error) int {
	var e *errutil.Error
	if errors.As(err, &e) {
		return e.Status
	}
	return 0
}

func TestListUsers(t *testing.T) {
	e := newEnv(t)
	groupID := e.store.NewGroup(e.org, "engineers")
	alice := e.store.NewUser(e.org, "alice")
	e.store.NewUser(e.org, "bob")
	e.store.AddUserToGroup(groupID, alice)

	users, total, err := e.svc.ListUsers(t.Context(), e.actor, &service.ListUsersInput{GroupID: groupID, Limit: 10})
	if err != nil {
		t.Fatal(err)
	}
	if total != 2 || len(users) != 2 || !users[0].IsPartOfGroup || users[1].IsPartOfGroup {
		t.Fatalf("got total=%d users=%+v", total, users)
	}

	users, _, err = e.svc.ListUsers(t.Context(), e.actor, &service.ListUsersInput{GroupID: groupID, Filter: models.UserFilterNonMembers})
	if err != nil || len(users) != 1 || users[0].IsPartOfGroup {
		t.Fatalf("non-members: %+v, %v", users, err)
	}
}

func TestListings_LinkedGroupShowsOwnerOrgMembersAndOwnProjects(t *testing.T) {
	e := newEnv(t)
	root := e.store.NewOrg()
	groupID := e.store.NewGroup(root, "shared")
	e.store.LinkGroupToOrg(groupID, e.org)
	rootUser := e.store.NewUser(root, "rooty")
	e.store.NewUser(e.org, "subby")
	rootIdentity := e.store.NewIdentity(root, "root-bot")
	e.store.AddUserToGroup(groupID, rootUser)
	e.store.AddIdentityToGroup(groupID, rootIdentity)
	e.store.NewProject(root, "root-project")
	subProject := e.store.NewProject(e.org, "sub-project")

	users, _, err := e.svc.ListUsers(t.Context(), e.actor, &service.ListUsersInput{GroupID: groupID})
	if err != nil || len(users) != 1 || users[0].ID != rootUser {
		t.Fatalf("users: %+v, %v", users, err)
	}
	identities, _, err := e.svc.ListMachineIdentities(t.Context(), e.actor, &service.ListMachineIdentitiesInput{GroupID: groupID})
	if err != nil || len(identities) != 1 || identities[0].ID != rootIdentity {
		t.Fatalf("identities: %+v, %v", identities, err)
	}
	members, total, err := e.svc.ListMembers(t.Context(), e.actor, &service.ListMembersInput{GroupID: groupID})
	if err != nil || total != 2 || len(members) != 2 {
		t.Fatalf("members: %+v, %d, %v", members, total, err)
	}
	projects, _, err := e.svc.ListProjects(t.Context(), e.actor, &service.ListProjectsInput{GroupID: groupID})
	if err != nil || len(projects) != 1 || projects[0].ID != subProject {
		t.Fatalf("projects: %+v, %v", projects, err)
	}
}

func TestListings_GroupOfAnotherOrgIsNotFound(t *testing.T) {
	e := newEnv(t)
	foreign := e.store.NewGroup(e.store.NewOrg(), "foreign")
	ctx := t.Context()

	calls := map[string]func() error{
		"users": func() error {
			_, _, err := e.svc.ListUsers(ctx, e.actor, &service.ListUsersInput{GroupID: foreign})
			return err
		},
		"machine identities": func() error {
			_, _, err := e.svc.ListMachineIdentities(ctx, e.actor, &service.ListMachineIdentitiesInput{GroupID: foreign})
			return err
		},
		"members": func() error {
			_, _, err := e.svc.ListMembers(ctx, e.actor, &service.ListMembersInput{GroupID: foreign})
			return err
		},
		"projects": func() error {
			_, _, err := e.svc.ListProjects(ctx, e.actor, &service.ListProjectsInput{GroupID: foreign})
			return err
		},
	}
	for name, call := range calls {
		err := call()
		if status(err) != 404 || err.Error() != "Failed to find group with ID "+foreign.String() {
			t.Errorf("%s: got %v, want 404 naming the group", name, err)
		}
	}
}

func TestListings_WithoutReadPermissionAreForbiddenBeforeLookup(t *testing.T) {
	e := newEnv(t)
	e.perm.allowed = nil
	ctx := t.Context()
	missing := uuid.New()

	if _, _, err := e.svc.ListUsers(ctx, e.actor, &service.ListUsersInput{GroupID: missing}); status(err) != 403 {
		t.Errorf("users: got %v, want 403 even for a missing group", err)
	}
	if _, _, err := e.svc.ListMachineIdentities(ctx, e.actor, &service.ListMachineIdentitiesInput{GroupID: missing}); status(err) != 403 {
		t.Errorf("machine identities: got %v, want 403", err)
	}
	if _, _, err := e.svc.ListMembers(ctx, e.actor, &service.ListMembersInput{GroupID: missing}); status(err) != 403 {
		t.Errorf("members: got %v, want 403", err)
	}
	if _, _, err := e.svc.ListProjects(ctx, e.actor, &service.ListProjectsInput{GroupID: missing}); status(err) != 403 {
		t.Errorf("projects: got %v, want 403", err)
	}
	if _, err := e.svc.ListAvailable(ctx, e.actor); status(err) != 403 {
		t.Errorf("available: got %v, want 403", err)
	}
	for _, action := range e.perm.asked {
		if action != service.ActionRead {
			t.Errorf("asked for %q, want only read", action)
		}
	}
}

func TestListAvailable(t *testing.T) {
	e := newEnv(t)
	root := e.store.NewOrg()
	e.actor.RootOrgID = root
	unlinked := e.store.NewGroup(root, "unlinked")
	e.store.LinkGroupToOrg(e.store.NewGroup(root, "linked"), e.org)

	groups, err := e.svc.ListAvailable(t.Context(), e.actor)
	if err != nil || len(groups) != 1 || groups[0].ID != unlinked {
		t.Fatalf("got %+v, %v, want only the unlinked root group", groups, err)
	}

	e.actor.OrgID = root
	groups, err = e.svc.ListAvailable(t.Context(), e.actor)
	if err != nil || len(groups) != 0 {
		t.Fatalf("root org: got %+v, %v, want none", groups, err)
	}
}
