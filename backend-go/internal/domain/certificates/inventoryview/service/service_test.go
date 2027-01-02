package service_test

import (
	"context"
	"io"
	"log/slog"
	"testing"

	"github.com/google/uuid"
	"github.com/stretchr/testify/require"

	"github.com/infisical/api/internal/domain/certificates/inventoryview/models"
	"github.com/infisical/api/internal/domain/certificates/inventoryview/service"
	ivtest "github.com/infisical/api/internal/domain/certificates/inventoryview/testing"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
)

type fakePermission struct{ denied map[service.Action]bool }

func (p *fakePermission) AssertInventoryViews(_ context.Context, _ *auth.Identity, _ string, a service.Action) error {
	if p.denied[a] {
		return errutil.Forbidden("denied")
	}
	return nil
}

type fakeApps struct {
	denied bool
	names  map[uuid.UUID]string
}

func (a *fakeApps) AssertInventoryViews(context.Context, *auth.Identity, string, uuid.UUID, service.Action) error {
	if a.denied {
		return errutil.Forbidden("app denied")
	}
	return nil
}

func (a *fakeApps) Name(_ context.Context, id uuid.UUID) (*string, error) {
	n, ok := a.names[id]
	if !ok {
		return nil, nil
	}
	return &n, nil
}

type env struct {
	svc   *service.Service
	store *ivtest.FakeStore
	perm  *fakePermission
	apps  *fakeApps
	alice *auth.Identity
	bob   *auth.Identity
	proj  string
	app   uuid.UUID
}

func setup(t *testing.T) *env {
	t.Helper()
	e := &env{
		store: ivtest.NewFakeStore(), perm: &fakePermission{denied: map[service.Action]bool{}},
		alice: &auth.Identity{ActorID: uuid.New()}, bob: &auth.Identity{ActorID: uuid.New()},
		proj: uuid.NewString(), app: uuid.New(),
	}
	e.apps = &fakeApps{names: map[uuid.UUID]string{e.app: "payments"}}
	e.svc = service.New(t.Context(), slog.New(slog.NewTextHandler(io.Discard, nil)), &service.Deps{
		Store: e.store, Permission: e.perm, Applications: e.apps,
	})
	return e
}

func ptr[T any](v T) *T { return &v }

var filters = models.Filters{JSON: []byte(`{}`)}

func requireErr(t *testing.T, err error, status int, msg string) {
	t.Helper()
	var e *errutil.Error
	require.ErrorAs(t, err, &e)
	require.Equal(t, status, e.Status)
	require.Equal(t, msg, e.Message)
}

func (e *env) create(t *testing.T, actor *auth.Identity, name string, shared bool, app *uuid.UUID) *service.Saved {
	t.Helper()
	v, err := e.svc.Create(t.Context(), actor, service.CreateInput{ProjectID: e.proj, ApplicationID: app, Name: name, Filters: filters, IsShared: shared})
	require.NoError(t, err)
	return v
}

func TestList(t *testing.T) {
	e := setup(t)
	e.create(t, e.alice, "shared", true, nil)
	e.create(t, e.alice, "mine", false, nil)
	e.create(t, e.bob, "bobs", false, nil)

	shared, own, err := e.svc.List(t.Context(), e.alice, e.proj, nil)
	require.NoError(t, err)
	require.Len(t, shared, 1)
	require.Equal(t, "shared", shared[0].Name())
	require.Len(t, own, 1)
	require.Equal(t, "mine", own[0].Name())

	e.perm.denied[service.ActionRead] = true
	_, _, err = e.svc.List(t.Context(), e.alice, e.proj, nil)
	requireErr(t, err, 403, "denied")
}

func TestCreate(t *testing.T) {
	t.Run("resolves the application name", func(t *testing.T) {
		e := setup(t)
		v := e.create(t, e.alice, "app view", true, &e.app)
		require.Equal(t, "payments", *v.ApplicationName)
	})

	t.Run("application views cannot filter by application", func(t *testing.T) {
		e := setup(t)
		_, err := e.svc.Create(t.Context(), e.alice, service.CreateInput{ProjectID: e.proj, ApplicationID: &e.app, Name: "x",
			Filters: models.Filters{JSON: []byte(`{"applicationIds":["a"]}`), FiltersApplications: true}})
		requireErr(t, err, 400, "Application filter is only available on project-wide inventory views.")
		shared, own, err := e.svc.List(t.Context(), e.alice, e.proj, &e.app)
		require.NoError(t, err)
		require.Empty(t, shared)
		require.Empty(t, own)
	})

	t.Run("duplicate names", func(t *testing.T) {
		e := setup(t)
		e.create(t, e.alice, "dup", false, nil)
		e.create(t, e.alice, "dup", true, nil)
		_, err := e.svc.Create(t.Context(), e.alice, service.CreateInput{ProjectID: e.proj, Name: "dup", Filters: filters})
		requireErr(t, err, 400, "You already have a view with this name")
		_, err = e.svc.Create(t.Context(), e.bob, service.CreateInput{ProjectID: e.proj, Name: "dup", Filters: filters, IsShared: true})
		requireErr(t, err, 400, "A shared view with this name already exists in this project")
	})

	t.Run("application permission decides application views", func(t *testing.T) {
		e := setup(t)
		e.apps.denied = true
		_, err := e.svc.Create(t.Context(), e.alice, service.CreateInput{ProjectID: e.proj, ApplicationID: &e.app, Name: "x", Filters: filters})
		requireErr(t, err, 403, "app denied")
	})
}

func TestUpdate(t *testing.T) {
	t.Run("owner edits", func(t *testing.T) {
		e := setup(t)
		v := e.create(t, e.alice, "before", false, nil)
		got, err := e.svc.Update(t.Context(), e.alice, e.proj, v.View.ID(), models.Change{Name: ptr("after"), Columns: []byte(`["ca"]`)})
		require.NoError(t, err)
		require.Equal(t, "after", got.View.Name())
		require.JSONEq(t, `["ca"]`, string(got.View.Record().Columns))
	})

	t.Run("missing or in another project is not found before permission", func(t *testing.T) {
		e := setup(t)
		e.perm.denied[service.ActionEdit] = true
		_, err := e.svc.Update(t.Context(), e.alice, e.proj, uuid.New(), models.Change{})
		requireErr(t, err, 404, "View not found")
		v := e.create(t, e.alice, "v", false, nil)
		_, err = e.svc.Update(t.Context(), e.alice, uuid.NewString(), v.View.ID(), models.Change{})
		requireErr(t, err, 404, "View not found")
		_, err = e.svc.Update(t.Context(), e.alice, e.proj, v.View.ID(), models.Change{})
		requireErr(t, err, 403, "denied")
	})

	t.Run("only the creator edits and nothing changes otherwise", func(t *testing.T) {
		e := setup(t)
		v := e.create(t, e.alice, "v", true, nil)
		_, err := e.svc.Update(t.Context(), e.bob, e.proj, v.View.ID(), models.Change{Name: ptr("stolen")})
		requireErr(t, err, 400, "You can only update your own views")
		got, err := e.store.FindByID(t.Context(), v.View.ID())
		require.NoError(t, err)
		require.Equal(t, "v", got.Name())
	})

	t.Run("application views cannot gain an application filter", func(t *testing.T) {
		e := setup(t)
		v := e.create(t, e.alice, "v", false, &e.app)
		_, err := e.svc.Update(t.Context(), e.alice, e.proj, v.View.ID(), models.Change{
			Name: ptr("renamed"), Filters: &models.Filters{JSON: []byte(`{}`), FiltersApplications: true},
		})
		requireErr(t, err, 400, "Application filter is only available on project-wide inventory views.")
		got, err := e.store.FindByID(t.Context(), v.View.ID())
		require.NoError(t, err)
		require.Equal(t, "v", got.Name())
	})

	t.Run("duplicate name on rename", func(t *testing.T) {
		e := setup(t)
		e.create(t, e.alice, "taken", false, nil)
		v := e.create(t, e.alice, "other", false, nil)
		_, err := e.svc.Update(t.Context(), e.alice, e.proj, v.View.ID(), models.Change{Name: ptr("taken")})
		requireErr(t, err, 400, "You already have a view with this name")
	})
}

func TestDelete(t *testing.T) {
	e := setup(t)
	v := e.create(t, e.alice, "v", false, &e.app)

	_, err := e.svc.Delete(t.Context(), e.bob, e.proj, v.View.ID())
	requireErr(t, err, 400, "You can only delete your own views")

	got, err := e.svc.Delete(t.Context(), e.alice, e.proj, v.View.ID())
	require.NoError(t, err)
	require.Equal(t, "payments", *got.ApplicationName)
	gone, err := e.store.FindByID(t.Context(), v.View.ID())
	require.NoError(t, err)
	require.Nil(t, gone)
}
