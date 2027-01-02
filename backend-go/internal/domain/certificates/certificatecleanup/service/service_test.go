package service_test

import (
	"context"
	"io"
	"log/slog"
	"testing"

	"github.com/google/uuid"
	"github.com/stretchr/testify/require"

	"github.com/infisical/api/internal/domain/certificates/certificatecleanup/models"
	"github.com/infisical/api/internal/domain/certificates/certificatecleanup/service"
	cctest "github.com/infisical/api/internal/domain/certificates/certificatecleanup/testing"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

type fakeRoles struct{ admin bool }

func (r *fakeRoles) IsProjectAdmin(context.Context, *auth.Identity, string) (bool, error) {
	return r.admin, nil
}

func ptr[T any](v T) *T { return &v }

func setup(t *testing.T) (*service.Service, *cctest.FakeStore, *fakeRoles) {
	t.Helper()
	st, roles := cctest.NewFakeStore(), &fakeRoles{admin: true}
	svc := service.New(t.Context(), slog.New(slog.NewTextHandler(io.Discard, nil)), &service.Deps{
		Store: st, Roles: roles, Tx: pgtx.NewInMemoryRunner(service.Stores{Configs: st}, st.Snapshot),
	})
	return svc, st, roles
}

func TestConfig(t *testing.T) {
	actor := &auth.Identity{ActorID: uuid.New(), OrgID: uuid.New()}
	project := uuid.NewString()

	t.Run("unconfigured project reads as nil", func(t *testing.T) {
		svc, _, _ := setup(t)
		c, err := svc.Get(t.Context(), actor, project)
		require.NoError(t, err)
		require.Nil(t, c)
	})

	t.Run("first update fills the defaults, later ones keep what they omit", func(t *testing.T) {
		svc, _, _ := setup(t)
		c, err := svc.Update(t.Context(), actor, project, models.Settings{IsEnabled: ptr(true)})
		require.NoError(t, err)
		require.Equal(t, 3, c.Record().PostExpiryRetentionDays)
		require.True(t, c.Record().SkipCertsWithActiveSyncs)

		c, err = svc.Update(t.Context(), actor, project, models.Settings{PostExpiryRetentionDays: ptr(7)})
		require.NoError(t, err)
		require.True(t, c.Record().IsEnabled)
		require.Equal(t, 7, c.Record().PostExpiryRetentionDays)
	})

	t.Run("non-admins are refused and nothing changes", func(t *testing.T) {
		svc, st, roles := setup(t)
		roles.admin = false
		_, err := svc.Get(t.Context(), actor, project)
		var e *errutil.Error
		require.ErrorAs(t, err, &e)
		require.Equal(t, 403, e.Status)
		require.Equal(t, "Only admins can access certificate cleanup configuration", e.Message)

		_, err = svc.Update(t.Context(), actor, project, models.Settings{IsEnabled: ptr(true)})
		require.ErrorAs(t, err, &e)
		require.Equal(t, "Only admins can modify certificate cleanup configuration", e.Message)
		got, err := st.FindByProjectID(t.Context(), project)
		require.NoError(t, err)
		require.Nil(t, got)
	})
}
