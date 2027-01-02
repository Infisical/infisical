package service_test

import (
	"context"
	"errors"
	"net/http"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/pam/deviceposture/models"
	"github.com/infisical/api/internal/domain/pam/deviceposture/service"
	deviceposturetest "github.com/infisical/api/internal/domain/pam/deviceposture/testing"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
)

const projectID = "pam-project"

type fakeProjects struct{}

func (fakeProjects) PamProjectID(context.Context, *auth.Identity) (string, error) {
	return projectID, nil
}

type fakeAccounts map[uuid.UUID]*service.Account

func (f fakeAccounts) FindAccount(_ context.Context, id uuid.UUID) (*service.Account, error) {
	return f[id], nil
}

type fakeMembership struct{ member bool }

func (m *fakeMembership) AssertMember(context.Context, *auth.Identity, string) error {
	if !m.member {
		return errutil.Forbidden("You are not a member of this project")
	}
	return nil
}

type fakePermissions struct{ allowed map[string]bool }

func (p *fakePermissions) AssertAccountAccess(_ context.Context, _ *auth.Identity, _ string, _ uuid.UUID, _ *uuid.UUID, action string) error {
	if !p.allowed[action] {
		return errutil.Forbidden("You are not allowed to %s on this account", action)
	}
	return nil
}

type env struct {
	svc      *service.Service
	store    *deviceposturetest.FakeStore
	accounts fakeAccounts
	member   *fakeMembership
	perms    *fakePermissions
}

func newEnv(t *testing.T) *env {
	t.Helper()
	e := &env{store: deviceposturetest.NewFakeStore(), accounts: fakeAccounts{}, member: &fakeMembership{member: true},
		perms: &fakePermissions{allowed: map[string]bool{"launch-sessions": true}}}
	e.svc = service.New(t.Context(), nil, &service.Deps{Store: e.store, Projects: fakeProjects{}, Accounts: e.accounts,
		Membership: e.member, Permissions: e.perms})
	return e
}

func newService(t *testing.T) (*service.Service, *deviceposturetest.FakeStore) {
	t.Helper()
	e := newEnv(t)
	return e.svc, e.store
}

func seed(t *testing.T, st *deviceposturetest.FakeStore, project string, userID uuid.UUID) *models.Verification {
	t.Helper()
	v, err := st.Create(t.Context(), models.Restore(&models.Record{ID: uuid.New(), ProjectID: project, AccountID: uuid.New(),
		UserID: userID, AccessType: "session", Status: models.StatusPending, ExpiresAt: time.Now().Add(time.Minute)}))
	if err != nil {
		t.Fatal(err)
	}
	return v
}

func assertStatus(t *testing.T, err error, status int, message string) {
	t.Helper()
	var e *errutil.Error
	if !errors.As(err, &e) || e.Status != status || e.Message != message {
		t.Fatalf("got %v, want %d %q", err, status, message)
	}
}

func TestGetVerification_ReturnsOwnVerification(t *testing.T) {
	svc, st := newService(t)
	user := &auth.Identity{Actor: auth.ActorTypeUser, ActorID: uuid.New()}
	v := seed(t, st, projectID, user.ActorID)
	view, err := svc.GetVerification(t.Context(), user, v.ID())
	if err != nil || view.ID != v.ID() || view.Status != models.StatusPending {
		t.Fatalf("view = %+v %v", view, err)
	}
}

func TestGetVerification_Rejections(t *testing.T) {
	svc, st := newService(t)
	user := &auth.Identity{Actor: auth.ActorTypeUser, ActorID: uuid.New()}
	others := seed(t, st, projectID, uuid.New())
	otherProject := seed(t, st, "other", user.ActorID)

	_, err := svc.GetVerification(t.Context(), user, others.ID())
	assertStatus(t, err, http.StatusNotFound, "Device verification not found")
	_, err = svc.GetVerification(t.Context(), user, otherProject.ID())
	assertStatus(t, err, http.StatusNotFound, "Device verification not found")
	_, err = svc.GetVerification(t.Context(), user, uuid.New())
	assertStatus(t, err, http.StatusNotFound, "Device verification not found")

	identity := &auth.Identity{Actor: auth.ActorTypeIdentity, ActorID: user.ActorID}
	_, err = svc.GetVerification(t.Context(), identity, otherProject.ID())
	assertStatus(t, err, http.StatusForbidden, "Only users can check a device. Machine identities have no device.")
}

func TestCreateVerification_IssuesPendingCode(t *testing.T) {
	e := newEnv(t)
	user := &auth.Identity{Actor: auth.ActorTypeUser, ActorID: uuid.New()}
	accountID := uuid.New()
	e.accounts[accountID] = &service.Account{ProjectID: projectID}
	v, err := e.svc.CreateVerification(t.Context(), user, accountID, models.AccessSession, false)
	if err != nil {
		t.Fatal(err)
	}
	if len(v.Code()) != 9 || v.Code()[4] != '-' || time.Until(v.ExpiresAt()) <= 4*time.Minute {
		t.Fatalf("ticket = %q %v", v.Code(), v.ExpiresAt())
	}
	view, err := e.svc.GetVerification(t.Context(), user, v.ID())
	if err != nil || view.Status != models.StatusPending {
		t.Fatalf("view = %+v %v", view, err)
	}
}

func TestCreateVerification_Rejections(t *testing.T) {
	e := newEnv(t)
	user := &auth.Identity{Actor: auth.ActorTypeUser, ActorID: uuid.New()}
	accountID, otherProject := uuid.New(), uuid.New()
	e.accounts[accountID] = &service.Account{ProjectID: projectID}
	e.accounts[otherProject] = &service.Account{ProjectID: "other"}

	_, err := e.svc.CreateVerification(t.Context(), &auth.Identity{Actor: auth.ActorTypeIdentity, ActorID: uuid.New()}, accountID, models.AccessSession, false)
	assertStatus(t, err, http.StatusForbidden, "Only users can check a device. Machine identities have no device.")
	_, err = e.svc.CreateVerification(t.Context(), user, otherProject, models.AccessSession, false)
	assertStatus(t, err, http.StatusNotFound, "Account not found")
	_, err = e.svc.CreateVerification(t.Context(), user, accountID, models.AccessCredential, false)
	assertStatus(t, err, http.StatusForbidden, "You are not allowed to view-credentials on this account")
	e.member.member = false
	_, err = e.svc.CreateVerification(t.Context(), user, accountID, models.AccessSession, false)
	assertStatus(t, err, http.StatusForbidden, "You are not a member of this project")
	if n := e.store.Count(); n != 0 {
		t.Fatalf("stored %d verifications", n)
	}
}
