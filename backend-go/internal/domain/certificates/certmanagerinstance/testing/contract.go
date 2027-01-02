package certmanagerinstancetest

import (
	"slices"
	"testing"

	"github.com/google/uuid"
	"github.com/stretchr/testify/require"

	"github.com/infisical/api/internal/domain/certificates/certmanagerinstance/models"
	"github.com/infisical/api/internal/domain/certificates/certmanagerinstance/store"
)

// Fixture is an organization with two Certificate Manager projects and one project of another type, plus a
// Certificate Manager project of a different organization.
type Fixture struct {
	OrgID             uuid.UUID
	CertManager       []models.Project
	OtherTypeProject  string
	OtherOrgProjectID string
}

// RunStoreContract is the behaviour every store.Store must have.
func RunStoreContract(t *testing.T, s store.Store, newFixture func(t *testing.T) Fixture) {
	t.Helper()
	ctx := t.Context()

	t.Run("lists only the organization's cert-manager projects", func(t *testing.T) {
		fx := newFixture(t)
		got, err := s.ListProjects(ctx, fx.OrgID)
		require.NoError(t, err)
		ids := make([]string, len(got))
		for i, p := range got {
			ids[i] = p.ID
			require.NotEmpty(t, p.Name)
			require.NotEmpty(t, p.Slug)
			require.False(t, p.CreatedAt.IsZero())
		}
		slices.Sort(ids)
		want := []string{fx.CertManager[0].ID, fx.CertManager[1].ID}
		slices.Sort(want)
		require.Equal(t, want, ids)
	})

	t.Run("is cert-manager project", func(t *testing.T) {
		fx := newFixture(t)
		ok, err := s.IsCertManagerProject(ctx, fx.CertManager[0].ID, fx.OrgID)
		require.NoError(t, err)
		require.True(t, ok)
		for _, id := range []string{fx.OtherTypeProject, fx.OtherOrgProjectID, uuid.NewString()} {
			ok, err = s.IsCertManagerProject(ctx, id, fx.OrgID)
			require.NoError(t, err)
			require.False(t, ok, id)
		}
	})

	t.Run("org default starts empty and can be set", func(t *testing.T) {
		fx := newFixture(t)
		org, err := s.FindOrg(ctx, fx.OrgID)
		require.NoError(t, err)
		require.NotNil(t, org)
		require.Nil(t, org.DefaultProjectID)

		require.NoError(t, s.SetDefaultProject(ctx, fx.OrgID, fx.CertManager[1].ID))
		org, err = s.FindOrg(ctx, fx.OrgID)
		require.NoError(t, err)
		require.Equal(t, fx.CertManager[1].ID, *org.DefaultProjectID)
	})

	t.Run("missing org is nil", func(t *testing.T) {
		org, err := s.FindOrg(ctx, uuid.New())
		require.NoError(t, err)
		require.Nil(t, org)
	})

	t.Run("projects without resources have no counts", func(t *testing.T) {
		fx := newFixture(t)
		counts, err := s.CountResources(ctx, []string{fx.CertManager[0].ID, fx.CertManager[1].ID})
		require.NoError(t, err)
		require.Empty(t, counts)
	})
}
