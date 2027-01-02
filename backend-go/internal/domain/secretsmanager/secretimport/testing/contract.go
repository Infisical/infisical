package secretimporttest

import (
	"context"
	"testing"

	"github.com/google/uuid"
	"github.com/stretchr/testify/require"

	"github.com/infisical/api/internal/domain/secretsmanager/secretimport/models"
	"github.com/infisical/api/internal/domain/secretsmanager/secretimport/store"
)

// NewFolder creates a folder and a live source environment to import from.
type NewFolder func(t *testing.T) (folderID uuid.UUID, source store.SourceEnv)

func RunStoreContract(t *testing.T, s store.Store, newFolder NewFolder) {
	ctx := context.Background()
	add := func(t *testing.T, folderID, env uuid.UUID, path string) *models.Import {
		t.Helper()
		last, err := s.LastPosition(ctx, folderID)
		require.NoError(t, err)
		created, err := s.Create(ctx, models.New(models.NewInput{FolderID: folderID, ImportEnv: env, ImportPath: path, Position: last + 1}))
		require.NoError(t, err)
		return created
	}
	positions := func(t *testing.T, folderID uuid.UUID) map[string]int {
		t.Helper()
		all, err := s.ListAllInFolder(ctx, folderID)
		require.NoError(t, err)
		out := map[string]int{}
		for _, i := range all {
			out[i.ImportPath()] = i.Position()
		}
		return out
	}

	t.Run("missing rows are nil", func(t *testing.T) {
		folderID, _ := newFolder(t)
		got, err := s.FindByID(ctx, uuid.New())
		require.NoError(t, err)
		require.Nil(t, got)
		got, err = s.Delete(ctx, folderID, uuid.New())
		require.NoError(t, err)
		require.Nil(t, got)
		last, err := s.LastPosition(ctx, folderID)
		require.NoError(t, err)
		require.Zero(t, last)
	})

	t.Run("create, find and list in position order", func(t *testing.T) {
		folderID, src := newFolder(t)
		b := add(t, folderID, src.ID, "/b")
		a := add(t, folderID, src.ID, "/a")
		require.Equal(t, 1, b.Position())
		require.Equal(t, 2, a.Position())

		got, err := s.FindInFolder(ctx, folderID, a.ID())
		require.NoError(t, err)
		require.Equal(t, "/a", got.ImportPath())
		other, err := s.FindInFolder(ctx, uuid.New(), a.ID())
		require.NoError(t, err)
		require.Nil(t, other)

		reading, err := s.FindReading(ctx, folderID, src.ID, "/b")
		require.NoError(t, err)
		require.Equal(t, b.ID(), reading.ID())

		listed, err := s.List(ctx, store.ListFilter{FolderID: folderID})
		require.NoError(t, err)
		require.Len(t, listed, 2)
		require.Equal(t, b.ID(), listed[0].Import.ID())
		require.Equal(t, src.Slug, listed[0].Source.Slug)
		require.Equal(t, src.ProjectID, listed[0].Source.ProjectID)

		searched, err := s.List(ctx, store.ListFilter{FolderID: folderID, Search: "A"})
		require.NoError(t, err)
		require.Len(t, searched, 1)
		paged, err := s.List(ctx, store.ListFilter{FolderID: folderID, Limit: 1, Offset: 1})
		require.NoError(t, err)
		require.Len(t, paged, 1)
		require.Equal(t, a.ID(), paged[0].Import.ID())

		n, err := s.CountInFolder(ctx, folderID)
		require.NoError(t, err)
		require.Equal(t, 2, n)

		readable, err := s.ListReadable(ctx, []uuid.UUID{folderID, uuid.New()})
		require.NoError(t, err)
		require.Len(t, readable, 2)
		require.Equal(t, b.ID(), readable[0].Import.ID())
		require.Equal(t, src.ID, readable[0].Source.ID)

		many, err := s.FindManyWithSource(ctx, []uuid.UUID{a.ID(), uuid.New()})
		require.NoError(t, err)
		require.Len(t, many, 1)
		require.Equal(t, "/a", many[0].Import.ImportPath())
		require.Equal(t, src.Slug, many[0].Source.Slug)
	})

	t.Run("save and shift positions", func(t *testing.T) {
		folderID, src := newFolder(t)
		one := add(t, folderID, src.ID, "/1")
		add(t, folderID, src.ID, "/2")
		add(t, folderID, src.ID, "/3")

		// The position constraint is checked at commit, so outside a transaction the moved import steps aside first.
		one.MoveTo(99)
		_, err := s.Save(ctx, one)
		require.NoError(t, err)
		require.NoError(t, s.Shift(ctx, folderID, 1, 3, 1))
		one.MoveTo(3)
		one.PointTo(src.ID, "/one")
		saved, err := s.Save(ctx, one)
		require.NoError(t, err)
		require.Equal(t, "/one", saved.ImportPath())
		require.Equal(t, map[string]int{"/2": 1, "/3": 2, "/one": 3}, positions(t, folderID))

		deleted, err := s.Delete(ctx, folderID, one.ID())
		require.NoError(t, err)
		require.Equal(t, one.ID(), deleted.ID())
		require.NoError(t, s.Shift(ctx, folderID, 3, -1, 1))
		require.Equal(t, map[string]int{"/2": 1, "/3": 2}, positions(t, folderID))
	})
}
