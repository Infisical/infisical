package inventoryviewtest

import (
	"testing"

	"github.com/google/uuid"
	"github.com/stretchr/testify/require"

	"github.com/infisical/api/internal/domain/certificates/inventoryview/models"
	"github.com/infisical/api/internal/domain/certificates/inventoryview/store"
)

// Fixture is a project with two users who may create views in it.
type Fixture struct {
	ProjectID     string
	Alice, Bob    uuid.UUID
	ApplicationID uuid.UUID
}

func view(t *testing.T, f Fixture, app *uuid.UUID, name string, owner uuid.UUID, shared bool) *models.View {
	t.Helper()
	v, err := models.NewView(f.ProjectID, app, name, models.Filters{JSON: []byte(`{"status":"active"}`)}, nil, owner, shared)
	require.NoError(t, err)
	return v
}

func names(vs []*models.View) []string {
	out := []string{}
	for _, v := range vs {
		out = append(out, v.Name())
	}
	return out
}

// RunStoreContract is the behaviour every store.Store must have.
func RunStoreContract(t *testing.T, s store.Store, newFixture func(t *testing.T) Fixture) {
	t.Helper()
	ctx := t.Context()

	t.Run("missing view is nil without an error", func(t *testing.T) {
		got, err := s.FindByID(ctx, uuid.New())
		require.NoError(t, err)
		require.Nil(t, got)
	})

	t.Run("lists shared and own views of the scope by name", func(t *testing.T) {
		f := newFixture(t)
		for _, v := range []*models.View{
			view(t, f, nil, "zeta", f.Alice, true),
			view(t, f, nil, "alpha", f.Alice, false),
			view(t, f, nil, "beta", f.Bob, false),
			view(t, f, &f.ApplicationID, "app", f.Alice, true),
		} {
			_, err := s.Create(ctx, v)
			require.NoError(t, err)
		}
		got, err := s.ListVisible(ctx, f.ProjectID, f.Alice, nil)
		require.NoError(t, err)
		require.Equal(t, []string{"alpha", "zeta"}, names(got))
		got, err = s.ListVisible(ctx, f.ProjectID, f.Bob, &f.ApplicationID)
		require.NoError(t, err)
		require.Equal(t, []string{"app"}, names(got))
	})

	t.Run("names are unique per scope and sharing", func(t *testing.T) {
		f := newFixture(t)
		_, err := s.Create(ctx, view(t, f, nil, "mine", f.Alice, false))
		require.NoError(t, err)
		_, err = s.Create(ctx, view(t, f, nil, "mine", f.Alice, false))
		require.ErrorIs(t, err, store.ErrDuplicateName)
		_, err = s.Create(ctx, view(t, f, nil, "mine", f.Bob, false))
		require.NoError(t, err)
		_, err = s.Create(ctx, view(t, f, nil, "mine", f.Alice, true))
		require.NoError(t, err)
		_, err = s.Create(ctx, view(t, f, nil, "mine", f.Bob, true))
		require.ErrorIs(t, err, store.ErrDuplicateName)
		_, err = s.Create(ctx, view(t, f, &f.ApplicationID, "mine", f.Alice, true))
		require.NoError(t, err)
	})

	t.Run("updates and deletes", func(t *testing.T) {
		f := newFixture(t)
		created, err := s.Create(ctx, view(t, f, nil, "before", f.Alice, false))
		require.NoError(t, err)
		name, shared := "after", true
		require.NoError(t, created.Edit(f.Alice, models.Change{Name: &name, IsShared: &shared, Columns: []byte(`["status"]`)}))
		updated, err := s.Update(ctx, created)
		require.NoError(t, err)
		require.Equal(t, "after", updated.Name())
		require.True(t, updated.IsShared())
		require.JSONEq(t, `["status"]`, string(updated.Record().Columns))
		require.JSONEq(t, `{"status":"active"}`, string(updated.Record().Filters))

		require.NoError(t, s.Delete(ctx, created.ID()))
		got, err := s.FindByID(ctx, created.ID())
		require.NoError(t, err)
		require.Nil(t, got)
	})
}
