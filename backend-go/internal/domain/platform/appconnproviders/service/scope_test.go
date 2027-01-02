package service_test

import (
	"context"
	"testing"

	"github.com/google/uuid"
	"github.com/stretchr/testify/require"

	"github.com/infisical/api/internal/domain/platform/appconnproviders/models"
	"github.com/infisical/api/internal/domain/platform/appconnproviders/service"
	"github.com/infisical/api/internal/domain/platform/appconnproviders/store"
	connstest "github.com/infisical/api/internal/domain/platform/appconnproviders/testing"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

type scopeFixture struct{}

func (f scopeFixture) ScopeAbility(context.Context, *auth.Identity, string) (service.ConnectionAbility, error) {
	return f, nil
}
func (scopeFixture) Assert(string, string, map[string]any) error { return nil }
func (scopeFixture) Can(string, string, map[string]any) bool     { return true }
func (scopeFixture) Encrypt(_ context.Context, _ uuid.UUID, _ *string, b []byte) ([]byte, error) {
	return b, nil
}
func (scopeFixture) Decrypt(_ context.Context, _ uuid.UUID, _ *string, b []byte) ([]byte, error) {
	return b, nil
}

func TestDeferredProviderPreservesExistingConnections(t *testing.T) {
	ctx := t.Context()
	mem := connstest.NewFakeStore()
	actor := &auth.Identity{OrgID: uuid.New()}
	app := models.AppNorthflank
	id := uuid.New()
	mem.Seed(models.Record{ID: id, OrgID: actor.OrgID, App: app, Name: "existing", Method: "api-token", EncryptedCredentials: []byte("{}")})
	f := scopeFixture{}
	s := service.NewCRUD(&service.CRUDDeps{Store: mem, Permission: f, Cipher: f,
		Tx: pgtx.NewInMemoryRunner[store.Store](mem, func() func() { return func() {} }),
	})
	assertDeferred := func(err error) {
		t.Helper()
		var refusal *errutil.Error
		require.ErrorAs(t, err, &refusal)
		require.Equal(t, 400, refusal.Status)
		require.Equal(t, "BadRequest", refusal.Name)
		require.Equal(t, "Northflank is not supported in this version", refusal.Message)
	}
	_, err := s.Create(ctx, actor, service.Create{App: app, Name: "new"})
	assertDeferred(err)
	renamed := "renamed"
	_, err = s.Update(ctx, actor, app, id, service.Update{Name: &renamed})
	assertDeferred(err)
	assertDeferred(s.Rotate(ctx, actor, app, id))
	views, err := s.List(ctx, actor, app, "")
	require.NoError(t, err)
	require.Len(t, views, 1)
	require.Equal(t, "existing", views[0].Record.Name)
	available, err := s.Available(ctx, actor, app, "")
	require.NoError(t, err)
	require.Len(t, available, 1)
	view, err := s.Get(ctx, actor, app, id)
	require.NoError(t, err)
	require.Equal(t, "existing", view.Record.Name)
	view, err = s.GetByName(ctx, actor, app, "", "existing")
	require.NoError(t, err)
	require.Equal(t, id, view.Record.ID)
	_, err = s.Delete(ctx, actor, app, id)
	require.NoError(t, err)
	views, err = s.List(ctx, actor, app, "")
	require.NoError(t, err)
	require.Empty(t, views)
}
