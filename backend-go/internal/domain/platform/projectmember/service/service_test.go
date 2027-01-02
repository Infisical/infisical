package service_test

import (
	"context"
	"errors"
	"log/slog"
	"net/http"
	"testing"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/platform/projectmember/service"
	projectmembertest "github.com/infisical/api/internal/domain/platform/projectmember/testing"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
)

type permission struct{ readable map[string]bool }

func (p *permission) AssertReadMembers(_ context.Context, _ *auth.Identity, projectID string) error {
	if !p.readable[projectID] {
		return errutil.Forbidden("You are not allowed to read on member")
	}
	return nil
}

type orgPermission struct{ denied bool }

func (p *orgPermission) AssertReadMembers(context.Context, *auth.Identity) error {
	if p.denied {
		return errutil.Forbidden("You are not allowed to read on member")
	}
	return nil
}

// aliases maps a typed identifier to the stored username, like the federated account lookup.
type aliases map[string]string

func (a aliases) Canonical(_ context.Context, _, identifier string) (string, error) {
	if username, ok := a[identifier]; ok {
		return username, nil
	}
	return identifier, nil
}

func status(err error) int {
	var apiErr *errutil.Error
	if errors.As(err, &apiErr) {
		return apiErr.Status
	}
	return 0
}

func TestMembershipReads(t *testing.T) {
	fake := projectmembertest.NewFakeStore()
	perm := &permission{readable: map[string]bool{}}
	svc := service.New(t.Context(), slog.New(slog.DiscardHandler), &service.Deps{Store: fake, ProjectPermission: perm})
	org := fake.NewOrg()
	actor := &auth.Identity{Actor: auth.ActorTypeUser, ActorID: uuid.New(), OrgID: org, RootOrgID: org}
	projectID, hidden := fake.NewProject(org), fake.NewProject(org)
	perm.readable[projectID] = true
	alice, bob := fake.NewUser("alice"), fake.NewUser("bob")
	aliceMembership := fake.AddMember(projectID, alice, "admin")
	fake.AddMember(projectID, bob, "member")
	aliceHidden := fake.AddMember(hidden, alice, "member")
	ctx := t.Context()

	memberships, err := svc.List(ctx, actor, projectID)
	if err != nil || len(memberships) != 2 || memberships[0].User.ID != alice {
		t.Fatalf("list = %+v, %v", memberships, err)
	}
	got, err := svc.GetByMembershipID(ctx, actor, projectID, aliceMembership.String())
	if err != nil || got.ID != aliceMembership || got.Roles[0].Role != "admin" {
		t.Fatalf("get = %+v, %v", got, err)
	}
	if got, err := svc.GetByUserID(ctx, actor, projectID, bob); err != nil || got.User.ID != bob {
		t.Fatalf("get by user = %+v, %v", got, err)
	}

	t.Run("a membership ID of another project resolves to the same user here", func(t *testing.T) {
		got, err := svc.GetByMembershipID(ctx, actor, projectID, aliceHidden.String())
		if err != nil || got.ID != aliceMembership {
			t.Fatalf("get = %+v, %v", got, err)
		}
	})

	t.Run("unknown membership ID is not found before the permission check", func(t *testing.T) {
		unknown := uuid.NewString()
		_, err := svc.GetByMembershipID(ctx, actor, hidden, unknown)
		if status(err) != http.StatusNotFound || err.Error() != "Membership with id "+unknown+" not found" {
			t.Fatalf("err = %v", err)
		}
		foreign := &auth.Identity{Actor: auth.ActorTypeUser, ActorID: uuid.New(), OrgID: fake.NewOrg()}
		if _, err := svc.GetByMembershipID(ctx, foreign, projectID, aliceMembership.String()); status(err) != http.StatusNotFound {
			t.Fatalf("another organization: err = %v", err)
		}
		if _, err := svc.GetByMembershipID(ctx, actor, projectID, "not-a-uuid"); status(err) != http.StatusInternalServerError {
			t.Fatalf("non-UUID: err = %v", err)
		}
	})

	t.Run("permission is checked before the membership lookup", func(t *testing.T) {
		if _, err := svc.List(ctx, actor, hidden); status(err) != http.StatusForbidden {
			t.Fatalf("list err = %v", err)
		}
		for _, userID := range []uuid.UUID{alice, uuid.New()} {
			if _, err := svc.GetByUserID(ctx, actor, hidden, userID); status(err) != http.StatusForbidden {
				t.Fatalf("get by user err = %v", err)
			}
		}
		if _, err := svc.GetByMembershipID(ctx, actor, hidden, aliceHidden.String()); status(err) != http.StatusForbidden {
			t.Fatalf("get err = %v", err)
		}
	})

	t.Run("a user outside the project is not found", func(t *testing.T) {
		_, err := svc.GetByUserID(ctx, actor, projectID, fake.NewUser("carol"))
		if status(err) != http.StatusNotFound || err.Error() != "User membership not found" {
			t.Fatalf("err = %v", err)
		}
	})
}

func TestListAvailableUsers(t *testing.T) {
	fake := projectmembertest.NewFakeStore()
	org := &orgPermission{}
	svc := service.New(t.Context(), slog.New(slog.DiscardHandler), &service.Deps{
		Store: fake, OrgPermission: org, ProjectPermission: &permission{},
	})
	orgID := fake.NewOrg()
	actor := &auth.Identity{Actor: auth.ActorTypeUser, ActorID: uuid.New(), OrgID: orgID, RootOrgID: orgID}
	projectID := fake.NewProject(orgID)
	member, candidate := fake.NewUser("member"), fake.NewUser("candidate")
	fake.AddOrgMember(orgID, member, true)
	fake.AddOrgMember(orgID, candidate, true)
	fake.AddMember(projectID, member, "admin")

	// The project's own member permission is not consulted: the fake denies every project.
	users, err := svc.ListAvailableUsers(t.Context(), actor, projectID)
	if err != nil || len(users) != 1 || users[0].ID != candidate {
		t.Fatalf("users = %+v, %v", users, err)
	}

	t.Run("a project of another organization is not found", func(t *testing.T) {
		foreign := fake.NewProject(fake.NewOrg())
		for _, id := range []string{foreign, uuid.NewString()} {
			_, err := svc.ListAvailableUsers(t.Context(), actor, id)
			if status(err) != http.StatusNotFound || err.Error() != "Project with ID '"+id+"' not found" {
				t.Fatalf("err = %v", err)
			}
		}
	})

	t.Run("organization permission is checked before the project lookup", func(t *testing.T) {
		org.denied = true
		defer func() { org.denied = false }()
		for _, id := range []string{projectID, uuid.NewString()} {
			if _, err := svc.ListAvailableUsers(t.Context(), actor, id); status(err) != http.StatusForbidden {
				t.Fatalf("err = %v", err)
			}
		}
	})
}

func TestGetByUsername(t *testing.T) {
	fake := projectmembertest.NewFakeStore()
	perm := &permission{readable: map[string]bool{}}
	svc := service.New(t.Context(), slog.New(slog.DiscardHandler), &service.Deps{
		Store: fake, ProjectPermission: perm, Usernames: aliases{"alice@idp": "alice"},
	})
	orgID := fake.NewOrg()
	actor := &auth.Identity{Actor: auth.ActorTypeUser, ActorID: uuid.New(), OrgID: orgID, RootOrgID: orgID}
	projectID, hidden := fake.NewProject(orgID), fake.NewProject(orgID)
	perm.readable[projectID] = true
	membershipID := fake.AddMember(projectID, fake.NewUser("alice"), "viewer", "admin")
	fake.GrantCustomRole(membershipID, "Deployer")
	fake.AddMember(hidden, fake.NewUser("bob"), "admin")

	for _, identifier := range []string{"alice", "alice@idp"} {
		got, err := svc.GetByUsername(t.Context(), actor, projectID, identifier)
		if err != nil || got.ID != membershipID {
			t.Fatalf("%s: %+v, %v", identifier, got, err)
		}
		if names := []string{got.Roles[0].Role, got.Roles[1].Role, got.Roles[2].Role}; names[0] != "admin" || names[1] != "custom" || names[2] != "viewer" {
			t.Fatalf("roles not ordered by name: %v", names)
		}
	}

	_, err := svc.GetByUsername(t.Context(), actor, projectID, "bob")
	if status(err) != http.StatusNotFound || err.Error() != "Project membership not found for user 'bob'" {
		t.Fatalf("err = %v", err)
	}
	for _, username := range []string{"bob", "nobody"} {
		if _, err := svc.GetByUsername(t.Context(), actor, hidden, username); status(err) != http.StatusForbidden {
			t.Fatalf("permission must be checked before the lookup: %v", err)
		}
	}
}
