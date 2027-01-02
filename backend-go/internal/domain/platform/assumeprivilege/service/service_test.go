package service

import (
	"context"
	"errors"
	"io"
	"log/slog"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
)

type fakeAbility struct {
	anyMember      bool
	memberEmails   map[string]bool
	identityIDs    map[string]bool
	memberChecks   []string
	identityChecks []string
}

func (a *fakeAbility) CanAssumeMember(email string) bool {
	a.memberChecks = append(a.memberChecks, email)
	if email == "" {
		return a.anyMember
	}
	return a.memberEmails[email]
}

func (a *fakeAbility) CanAssumeIdentity(id string) bool {
	a.identityChecks = append(a.identityChecks, id)
	return a.identityIDs[id]
}

// fakePermission holds each project member's ability; a non-member is refused
// the way the permission service refuses it.
type fakePermission struct {
	members map[uuid.UUID]*fakeAbility
	lookups []ProjectActor
}

func (p *fakePermission) ProjectAbility(_ context.Context, actor ProjectActor, _ string) (Ability, error) {
	p.lookups = append(p.lookups, actor)
	ability, ok := p.members[actor.ID]
	if !ok {
		return nil, errutil.Forbidden("You are not a member of this project")
	}
	return ability, nil
}

type fakeActors struct {
	emails, usernames, identityNames map[uuid.UUID]string
}

func (a fakeActors) FindUser(_ context.Context, id uuid.UUID) (email, username string, found bool, err error) {
	username, found = a.usernames[id]
	return a.emails[id], username, found, nil
}

func (a fakeActors) FindIdentityName(_ context.Context, id uuid.UUID) (name string, found bool, err error) {
	name, found = a.identityNames[id]
	return name, found, nil
}

type fixture struct {
	svc        *Service
	permission *fakePermission
	requester  *auth.Identity
	ability    *fakeAbility
	targetUser uuid.UUID
	targetIdt  uuid.UUID
}

const targetEmail = "target@example.com"

func newFixture() *fixture {
	f := &fixture{targetUser: uuid.New(), targetIdt: uuid.New()}
	f.requester = &auth.Identity{
		Actor: auth.ActorTypeUser, ActorID: uuid.New(), OrgID: uuid.New(), AuthMode: auth.AuthModeJWT,
		AuthMethod: auth.ActorAuthMethod("email"), TokenVersionID: uuid.New(),
	}
	f.ability = &fakeAbility{
		anyMember:    true,
		memberEmails: map[string]bool{targetEmail: true},
		identityIDs:  map[string]bool{f.targetIdt.String(): true},
	}
	f.permission = &fakePermission{members: map[uuid.UUID]*fakeAbility{
		f.requester.ActorID: f.ability, f.targetUser: {}, f.targetIdt: {},
	}}
	f.svc = New(context.Background(), slog.New(slog.NewTextHandler(io.Discard, nil)), &Deps{
		AuthSecret: "assume-privilege-test-secret",
		Permission: f.permission,
		Actors: fakeActors{
			emails:        map[uuid.UUID]string{f.targetUser: targetEmail},
			usernames:     map[uuid.UUID]string{f.targetUser: "target-username"},
			identityNames: map[uuid.UUID]string{f.targetIdt: "ci-identity"},
		},
	})
	return f
}

func (f *fixture) assume(actorType auth.ActorType, id uuid.UUID) (*AssumeResult, error) {
	return f.svc.AssumeProjectPrivileges(context.Background(), f.requester, AssumeInput{
		TargetActorType: actorType, TargetActorID: id.String(), ProjectID: "project-1",
	})
}

func (f *fixture) verify(token string) (*auth.AssumedPrivilegeDetails, error) {
	return f.svc.VerifyAssumePrivilegeToken(context.Background(), token, f.requester.TokenVersionID, f.requester.AuthMethod, f.requester.OrgID)
}

func assertDomainError(t *testing.T, err error, status int, name, message string) {
	t.Helper()
	var domainErr *errutil.Error
	if !errors.As(err, &domainErr) {
		t.Fatalf("got %v, want a domain error", err)
	}
	if domainErr.Status != status || domainErr.Name != name || (message != "" && domainErr.Message != message) {
		t.Fatalf("got %d %q %q, want %d %q %q", domainErr.Status, domainErr.Name, domainErr.Message, status, name, message)
	}
}

func TestAssumeProjectPrivileges_UserTargetRoundTrips(t *testing.T) {
	f := newFixture()
	result, err := f.assume(auth.ActorTypeUser, f.targetUser)
	if err != nil {
		t.Fatalf("AssumeProjectPrivileges: %v", err)
	}
	if result.ActorType != auth.ActorTypeUser || result.ActorID != f.targetUser.String() || result.ProjectID != "project-1" {
		t.Fatalf("unexpected result %+v", result)
	}
	if got := f.ability.memberChecks; len(got) != 2 || got[0] != "" || got[1] != targetEmail {
		t.Fatalf("member checks = %q, want the unconditioned check then the target's email", got)
	}
	target := f.permission.lookups[1]
	if target.ID != f.targetUser || target.AuthMethod != f.requester.AuthMethod || target.OrgID != f.requester.OrgID {
		t.Fatalf("target membership looked up as %+v, want the requester's sign-in method and org", target)
	}

	details, err := f.verify(result.AssumePrivilegesToken)
	if err != nil {
		t.Fatalf("VerifyAssumePrivilegeToken: %v", err)
	}
	if details.ActorType != auth.ActorTypeUser || details.ActorID != f.targetUser || details.RequesterID != f.requester.ActorID ||
		details.ProjectID != "project-1" || details.TokenVersionID != f.requester.TokenVersionID || details.ActorName != "target-username" {
		t.Fatalf("unexpected details %+v", details)
	}
}

func TestAssumeProjectPrivileges_IdentityTargetRoundTrips(t *testing.T) {
	f := newFixture()
	result, err := f.assume(auth.ActorTypeIdentity, f.targetIdt)
	if err != nil {
		t.Fatalf("AssumeProjectPrivileges: %v", err)
	}
	if target := f.permission.lookups[1]; target.Type != auth.ActorTypeIdentity || target.AuthMethod != "" {
		t.Fatalf("identity target looked up as %+v, want no sign-in method", target)
	}
	details, err := f.verify(result.AssumePrivilegesToken)
	if err != nil {
		t.Fatalf("VerifyAssumePrivilegeToken: %v", err)
	}
	if details.ActorType != auth.ActorTypeIdentity || details.ActorID != f.targetIdt || details.ActorName != "ci-identity" {
		t.Fatalf("unexpected details %+v", details)
	}
}

func TestAssumeProjectPrivileges_Rejections(t *testing.T) {
	cases := []struct {
		name      string
		arrange   func(f *fixture)
		actorType auth.ActorType
		target    func(f *fixture) uuid.UUID
		status    int
		errName   string
		message   string
		lookups   int
	}{
		{
			name:      "requester is not a project member",
			arrange:   func(f *fixture) { delete(f.permission.members, f.requester.ActorID) },
			actorType: auth.ActorTypeUser, target: func(f *fixture) uuid.UUID { return f.targetUser },
			status: 403, errName: "ForbiddenError", lookups: 1,
		},
		{
			name:      "requester may not assume members",
			arrange:   func(f *fixture) { f.ability.anyMember = false },
			actorType: auth.ActorTypeUser, target: func(f *fixture) uuid.UUID { return f.targetUser },
			status: 403, errName: "PermissionDenied", message: "You are not allowed to assume-privileges on member", lookups: 1,
		},
		{
			name:      "requester may not assume this identity",
			arrange:   func(f *fixture) { f.ability.identityIDs = nil },
			actorType: auth.ActorTypeIdentity, target: func(f *fixture) uuid.UUID { return f.targetIdt },
			status: 403, errName: "PermissionDenied", message: "You are not allowed to assume-privileges on identity", lookups: 1,
		},
		{
			name:      "target is not a project member",
			arrange:   func(f *fixture) { delete(f.permission.members, f.targetUser) },
			actorType: auth.ActorTypeUser, target: func(f *fixture) uuid.UUID { return f.targetUser },
			status: 403, errName: "ForbiddenError", lookups: 2,
		},
		{
			name:      "permission is conditioned on another member's email",
			arrange:   func(f *fixture) { f.ability.memberEmails = map[string]bool{"someone-else@example.com": true} },
			actorType: auth.ActorTypeUser, target: func(f *fixture) uuid.UUID { return f.targetUser },
			status: 403, errName: "PermissionDenied", message: "You are not allowed to assume-privileges on member", lookups: 2,
		},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			f := newFixture()
			tc.arrange(f)
			result, err := f.assume(tc.actorType, tc.target(f))
			if result != nil {
				t.Fatalf("got a session token, want a rejection")
			}
			assertDomainError(t, err, tc.status, tc.errName, tc.message)
			if len(f.permission.lookups) != tc.lookups {
				t.Fatalf("made %d permission lookups, want %d", len(f.permission.lookups), tc.lookups)
			}
		})
	}
}

func TestVerifyAssumePrivilegeToken_Rejections(t *testing.T) {
	t.Run("garbage token", func(t *testing.T) {
		f := newFixture()
		_, err := f.verify("not-a-jwt")
		assertDomainError(t, err, 403, "TokenError", "")
	})

	t.Run("token signed with another secret", func(t *testing.T) {
		f := newFixture()
		secret := f.svc.authSecret
		f.svc.authSecret = []byte("another-secret")
		result, err := f.assume(auth.ActorTypeUser, f.targetUser)
		if err != nil {
			t.Fatalf("AssumeProjectPrivileges: %v", err)
		}
		f.svc.authSecret = secret
		_, err = f.verify(result.AssumePrivilegesToken)
		assertDomainError(t, err, 403, "TokenError", "")
	})

	t.Run("expired session", func(t *testing.T) {
		f := newFixture()
		f.svc.now = func() time.Time { return time.Now().Add(-2 * time.Hour) }
		result, err := f.assume(auth.ActorTypeUser, f.targetUser)
		if err != nil {
			t.Fatalf("AssumeProjectPrivileges: %v", err)
		}
		_, err = f.verify(result.AssumePrivilegesToken)
		assertDomainError(t, err, 403, "TokenError", "")
	})

	t.Run("issued to another login session", func(t *testing.T) {
		f := newFixture()
		result, err := f.assume(auth.ActorTypeUser, f.targetUser)
		if err != nil {
			t.Fatalf("AssumeProjectPrivileges: %v", err)
		}
		_, err = f.svc.VerifyAssumePrivilegeToken(context.Background(), result.AssumePrivilegesToken, uuid.New(), f.requester.AuthMethod, f.requester.OrgID)
		assertDomainError(t, err, 403, "ForbiddenError", "Invalid token version")
	})

	t.Run("requester lost the permission", func(t *testing.T) {
		f := newFixture()
		result, err := f.assume(auth.ActorTypeIdentity, f.targetIdt)
		if err != nil {
			t.Fatalf("AssumeProjectPrivileges: %v", err)
		}
		f.ability.identityIDs = nil
		_, err = f.verify(result.AssumePrivilegesToken)
		assertDomainError(t, err, 403, "PermissionDenied", "You are not allowed to assume-privileges on identity")
	})

	t.Run("requester left the project", func(t *testing.T) {
		f := newFixture()
		result, err := f.assume(auth.ActorTypeUser, f.targetUser)
		if err != nil {
			t.Fatalf("AssumeProjectPrivileges: %v", err)
		}
		delete(f.permission.members, f.requester.ActorID)
		_, err = f.verify(result.AssumePrivilegesToken)
		assertDomainError(t, err, 403, "ForbiddenError", "")
	})
}
