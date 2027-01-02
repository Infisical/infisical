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

func newService(t *testing.T) (*service.Service, *deviceposturetest.FakeStore) {
	t.Helper()
	st := deviceposturetest.NewFakeStore()
	return service.New(t.Context(), nil, &service.Deps{Store: st, Projects: fakeProjects{}}), st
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
