package certificateprofiletest

import (
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/stretchr/testify/require"

	"github.com/infisical/api/internal/domain/certificates/certificateprofile/models"
	"github.com/infisical/api/internal/domain/certificates/certificateprofile/store"
)

// Fixture is a Certificate Manager project of an org with one certificate policy, and a way to add profiles to it.
type Fixture struct {
	OrgID      uuid.UUID
	ProjectID  string
	Policy     models.PolicySummary
	AddProfile func(t *testing.T, r models.Record)
}

func ptr[T any](v T) *T { return &v }

// RunStoreContract is the behaviour every store.Store must have.
func RunStoreContract(t *testing.T, s store.Store, newFixture func(t *testing.T) Fixture) {
	t.Helper()
	ctx := t.Context()

	add := func(t *testing.T, fx Fixture, slug string) models.Record {
		t.Helper()
		now := time.Now().UTC().Truncate(time.Millisecond)
		r := models.Record{
			ID: uuid.New(), ProjectID: fx.ProjectID, PolicyID: fx.Policy.ID, Slug: slug, Description: ptr("desc"),
			EnrollmentType: models.EnrollmentAPI, IssuerType: models.IssuerSelfSigned,
			ExternalConfigs: ptr(`{"template":"web"}`), Defaults: []byte(`{"ttlDays":30}`), CreatedAt: now, UpdatedAt: now,
		}
		fx.AddProfile(t, r)
		return r
	}

	t.Run("finds by id and by slug within the project", func(t *testing.T) {
		fx := newFixture(t)
		r := add(t, fx, "web")

		got, err := s.FindByID(ctx, r.ID)
		require.NoError(t, err)
		require.NotNil(t, got)
		require.Equal(t, "web", got.Slug())
		require.Equal(t, fx.Policy.ID, got.PolicyID())
		require.Equal(t, models.IssuerSelfSigned, got.IssuerType())
		require.JSONEq(t, `{"template":"web"}`, string(got.ExternalConfigs()))
		require.JSONEq(t, `{"ttlDays":30}`, string(got.Defaults()))

		bySlug, err := s.FindBySlug(ctx, fx.ProjectID, "web")
		require.NoError(t, err)
		require.NotNil(t, bySlug)
		require.Equal(t, r.ID, bySlug.ID())

		other := newFixture(t)
		missing, err := s.FindBySlug(ctx, other.ProjectID, "web")
		require.NoError(t, err)
		require.Nil(t, missing)
	})

	t.Run("absent profiles are nil without an error", func(t *testing.T) {
		got, err := s.FindByID(ctx, uuid.New())
		require.NoError(t, err)
		require.Nil(t, got)
		details, err := s.FindDetails(ctx, uuid.New())
		require.NoError(t, err)
		require.Nil(t, details)
		deleted, err := s.Delete(ctx, uuid.New())
		require.NoError(t, err)
		require.Nil(t, deleted)
	})

	t.Run("details carry the owning org and the policy", func(t *testing.T) {
		fx := newFixture(t)
		r := add(t, fx, "details")
		d, err := s.FindDetails(ctx, r.ID)
		require.NoError(t, err)
		require.NotNil(t, d)
		require.Equal(t, fx.OrgID, d.OrgID)
		require.Equal(t, r.ID, d.Profile.ID())
		require.NotNil(t, d.Policy)
		require.Equal(t, fx.Policy.Name, d.Policy.Name)
		require.Nil(t, d.CA)
		require.Nil(t, d.EST)
		require.Nil(t, d.SCEP)
	})

	t.Run("lists a project's profiles newest first, filtered", func(t *testing.T) {
		fx := newFixture(t)
		older := add(t, fx, "alpha-web")
		time.Sleep(2 * time.Millisecond)
		newer := add(t, fx, "beta")
		add(t, newFixture(t), "alpha-other-project")

		all, err := s.List(ctx, store.ListFilter{ProjectID: fx.ProjectID})
		require.NoError(t, err)
		require.Len(t, all, 2)
		require.Equal(t, newer.ID, all[0].Profile.ID())
		require.Equal(t, older.ID, all[1].Profile.ID())
		require.NotNil(t, all[0].Policy)

		found, err := s.List(ctx, store.ListFilter{ProjectID: fx.ProjectID, Search: "ALPHA"})
		require.NoError(t, err)
		require.Len(t, found, 1)
		require.Equal(t, older.ID, found[0].Profile.ID())

		byID, err := s.List(ctx, store.ListFilter{ProjectID: fx.ProjectID, IDs: []uuid.UUID{newer.ID}})
		require.NoError(t, err)
		require.Len(t, byID, 1)

		none, err := s.List(ctx, store.ListFilter{ProjectID: fx.ProjectID, IDs: []uuid.UUID{}})
		require.NoError(t, err)
		require.Empty(t, none)

		est, err := s.List(ctx, store.ListFilter{ProjectID: fx.ProjectID, EnrollmentType: models.EnrollmentEST, IssuerType: models.IssuerSelfSigned})
		require.NoError(t, err)
		require.Empty(t, est)
	})

	t.Run("delete returns the removed profile", func(t *testing.T) {
		fx := newFixture(t)
		r := add(t, fx, "gone")
		deleted, err := s.Delete(ctx, r.ID)
		require.NoError(t, err)
		require.NotNil(t, deleted)
		require.Equal(t, r.ID, deleted.ID())
		got, err := s.FindByID(ctx, r.ID)
		require.NoError(t, err)
		require.Nil(t, got)
	})
}
