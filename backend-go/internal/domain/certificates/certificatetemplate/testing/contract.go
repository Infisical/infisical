package certificatetemplatetest

import (
	"testing"

	"github.com/stretchr/testify/require"

	"github.com/infisical/api/internal/domain/certificates/certificatetemplate/models"
	"github.com/infisical/api/internal/domain/certificates/certificatetemplate/store"
)

// Fixtures is a project with one internal CA named CAName whose friendly name is CAFriendlyName.
type Fixtures struct {
	ProjectID      string
	CAID           string
	CAName         string
	CAFriendlyName string
}

func RunStoreContract(t *testing.T, s store.Store, fixtures func(t *testing.T) Fixtures) {
	t.Run("template lifecycle", func(t *testing.T) {
		fx := fixtures(t)
		ctx := t.Context()
		tpl, err := models.NewTemplate(models.Draft{
			CAID: fx.CAID, Name: "web", CommonName: ".*.example.com", SubjectAlternativeName: ".*.example.com", TTL: "30d",
		})
		require.NoError(t, err)
		created, err := s.Create(ctx, tpl)
		require.NoError(t, err)
		require.NotEmpty(t, created.ID())
		rec := created.Record()
		require.Equal(t, fx.CAID, rec.CAID)
		require.Nil(t, rec.PkiCollectionID)
		require.Equal(t, models.DefaultKeyUsages, rec.KeyUsages)
		require.Equal(t, []string{}, rec.ExtendedKeyUsages)

		byID, err := s.FindByID(ctx, created.ID())
		require.NoError(t, err)
		require.Equal(t, fx.ProjectID, byID.ProjectID())
		require.Equal(t, fx.CAFriendlyName, byID.Record().CAName)

		byName, err := s.FindByName(ctx, fx.ProjectID, "web")
		require.NoError(t, err)
		require.Equal(t, created.ID(), byName.ID())
		require.Equal(t, fx.CAName, byName.Record().CAName)

		ttl, name := "1y", "api"
		byID.Edit(models.Changes{Name: &name, TTL: &ttl, ExtendedKeyUsages: []string{"serverAuth"}})
		updated, err := s.Update(ctx, byID)
		require.NoError(t, err)
		require.Equal(t, "api", updated.Name())
		require.Equal(t, "1y", updated.Record().TTL)
		require.Equal(t, []string{"serverAuth"}, updated.Record().ExtendedKeyUsages)
		require.Equal(t, ".*.example.com", updated.Record().CommonName)

		gone, err := s.FindByName(ctx, fx.ProjectID, "web")
		require.NoError(t, err)
		require.Nil(t, gone)

		deleted, err := s.Delete(ctx, created.ID())
		require.NoError(t, err)
		require.Equal(t, "api", deleted.Name())
		missing, err := s.FindByID(ctx, created.ID())
		require.NoError(t, err)
		require.Nil(t, missing)
		again, err := s.Delete(ctx, created.ID())
		require.NoError(t, err)
		require.Nil(t, again)
	})

	t.Run("list pages a project's templates and counts them all", func(t *testing.T) {
		fx := fixtures(t)
		ctx := t.Context()
		for _, name := range []string{"one", "two", "three"} {
			tpl, err := models.NewTemplate(models.Draft{CAID: fx.CAID, Name: name, CommonName: "a", SubjectAlternativeName: "a", TTL: "1d"})
			require.NoError(t, err)
			_, err = s.Create(ctx, tpl)
			require.NoError(t, err)
		}
		page, total, err := s.List(ctx, fx.ProjectID, 2, 1)
		require.NoError(t, err)
		require.Len(t, page, 2)
		require.Equal(t, 3, total)
		require.Equal(t, fx.CAName, page[0].Record().CAName)

		all, total, err := s.List(ctx, fx.ProjectID, 0, 0)
		require.NoError(t, err)
		require.Len(t, all, 3)
		require.Equal(t, 3, total)

		none, total, err := s.List(ctx, "other-project", 10, 0)
		require.NoError(t, err)
		require.Empty(t, none)
		require.Zero(t, total)
	})

	t.Run("missing rows are nil without error", func(t *testing.T) {
		fx := fixtures(t)
		ctx := t.Context()
		found, err := s.FindByName(ctx, fx.ProjectID, "absent")
		require.NoError(t, err)
		require.Nil(t, found)
		found, err = s.FindByID(ctx, "00000000-0000-0000-0000-000000000000")
		require.NoError(t, err)
		require.Nil(t, found)
	})
}
