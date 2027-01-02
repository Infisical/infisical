package service_test

import (
	"context"
	"errors"
	"io"
	"log/slog"
	"net/http"
	"testing"

	"github.com/google/uuid"
	"github.com/stretchr/testify/require"

	"github.com/infisical/api/internal/domain/certificates/legacypkialert/models"
	"github.com/infisical/api/internal/domain/certificates/legacypkialert/service"
	legacypkialerttest "github.com/infisical/api/internal/domain/certificates/legacypkialert/testing"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
)

type perms struct {
	deny  bool
	calls int
}

func (p *perms) AssertProject(_ context.Context, _ *auth.Identity, _ string, action service.Action) error {
	p.calls++
	if p.deny {
		return errutil.Forbidden("You are not allowed to %s on pki-alerts", action).WithName("PermissionDenied")
	}
	return nil
}

type collections map[uuid.UUID]string

func (c collections) ProjectOf(_ context.Context, id uuid.UUID) (*string, error) {
	p, ok := c[id]
	if !ok {
		return nil, nil //nolint:nilnil // absent collection
	}
	return &p, nil
}

type env struct {
	svc        *service.Service
	store      *legacypkialerttest.FakeStore
	perm       *perms
	project    string
	collection uuid.UUID
	other      uuid.UUID
}

func setup() *env {
	e := &env{store: legacypkialerttest.NewFakeStore(), perm: &perms{}, project: uuid.NewString(), collection: uuid.New(), other: uuid.New()}
	e.svc = service.New(context.Background(), slog.New(slog.NewTextHandler(io.Discard, nil)), &service.Deps{
		Store: e.store, Permission: e.perm, Collections: collections{e.collection: e.project, e.other: uuid.NewString()},
	})
	return e
}

func status(err error) int {
	var e *errutil.Error
	if errors.As(err, &e) {
		return e.Status
	}
	return 0
}

var actor = &auth.Identity{ActorID: uuid.New(), OrgID: uuid.New()}

func (e *env) create(t *testing.T) *models.Alert {
	t.Helper()
	a, err := e.svc.Create(t.Context(), actor, service.CreateInput{
		ProjectID: e.project, CollectionID: e.collection, Name: "expiry", AlertBeforeDays: 30, Emails: []string{"a@example.com", "b@example.com"},
	})
	require.NoError(t, err)
	return a
}

func TestCreate(t *testing.T) {
	e := setup()
	a := e.create(t)
	require.Equal(t, "a@example.com,b@example.com", a.RecipientEmails)

	_, err := e.svc.Create(t.Context(), actor, service.CreateInput{ProjectID: e.project, CollectionID: uuid.New(), Name: "x", Emails: []string{"a@example.com"}})
	require.Equal(t, http.StatusNotFound, status(err))
	_, err = e.svc.Create(t.Context(), actor, service.CreateInput{ProjectID: e.project, CollectionID: e.other, Name: "x", Emails: []string{"a@example.com"}})
	require.Equal(t, http.StatusForbidden, status(err))
	require.EqualError(t, err, "PKI collection does not belong to the specified project.")
	require.Equal(t, 1, e.store.Len())
}

func TestCreate_PermissionBeforeCollectionLookup(t *testing.T) {
	e := setup()
	e.perm.deny = true
	_, err := e.svc.Create(t.Context(), actor, service.CreateInput{ProjectID: e.project, CollectionID: uuid.New(), Name: "x"})
	require.Equal(t, http.StatusForbidden, status(err))
	require.Zero(t, e.store.Len())
}

func TestGetUpdateDelete_NotFoundBeforePermission(t *testing.T) {
	e := setup()
	id := uuid.New()
	_, err := e.svc.Get(t.Context(), actor, id)
	require.Equal(t, http.StatusNotFound, status(err))
	require.EqualError(t, err, "Alert with ID '"+id.String()+"' not found")
	_, err = e.svc.Update(t.Context(), actor, id, models.Changes{})
	require.Equal(t, http.StatusNotFound, status(err))
	_, err = e.svc.Delete(t.Context(), actor, id)
	require.Equal(t, http.StatusNotFound, status(err))
	require.Zero(t, e.perm.calls)
}

func TestUpdate(t *testing.T) {
	e := setup()
	a := e.create(t)
	days := 7
	updated, err := e.svc.Update(t.Context(), actor, a.ID, models.Changes{AlertBeforeDays: &days, Emails: []string{"c@example.com"}})
	require.NoError(t, err)
	require.Equal(t, "expiry", updated.Name)
	require.Equal(t, 7, updated.AlertBeforeDays)
	require.Equal(t, "c@example.com", updated.RecipientEmails)

	_, err = e.svc.Update(t.Context(), actor, a.ID, models.Changes{CollectionID: &e.other, AlertBeforeDays: &days})
	require.Equal(t, http.StatusForbidden, status(err))
	unchanged, _ := e.svc.Get(t.Context(), actor, a.ID)
	require.Equal(t, e.collection, unchanged.CollectionID)
}

func TestDelete_DeniedLeavesAlert(t *testing.T) {
	e := setup()
	a := e.create(t)
	e.perm.deny = true
	_, err := e.svc.Delete(t.Context(), actor, a.ID)
	require.Equal(t, http.StatusForbidden, status(err))
	require.Equal(t, 1, e.store.Len())
	e.perm.deny = false
	_, err = e.svc.Delete(t.Context(), actor, a.ID)
	require.NoError(t, err)
	require.Zero(t, e.store.Len())
}
