package pkisynctest

import (
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/stretchr/testify/require"

	"github.com/infisical/api/internal/domain/certificates/pkisync/models"
	"github.com/infisical/api/internal/domain/certificates/pkisync/store"
	"github.com/infisical/api/internal/platform/permission/casl"
)

// NewCertificate returns a live certificate fixture of the application.
func NewCertificate(app ApplicationFixture, commonName string) CertificateFixture {
	now := time.Now().UTC().Truncate(time.Millisecond)
	appID := app.ID
	return CertificateFixture{
		Certificate: models.Certificate{
			ID: uuid.New(), ProjectID: app.ProjectID, ApplicationID: &appID, OrderID: uuid.New(), CommonName: commonName,
			SerialNumber: uuid.NewString()[:16], Status: models.CertificateActive, NotAfter: now.Add(24 * time.Hour),
		},
		NotBefore: now.Add(-time.Hour), CreatedAt: now,
	}
}

func matchedIDs(found []models.MatchedCertificate) []uuid.UUID {
	out := []uuid.UUID{}
	for _, c := range found {
		out = append(out, c.ID)
	}
	return out
}

func runCertificateContract(t *testing.T, s store.Store, seed Seeder) {
	t.Run("MatchCertificates applies the order, profile and metadata filters to live certificates only", func(t *testing.T) {
		project := seed.NewProject(t)
		app := seed.AddApplication(t, project, "match", 1)
		other := seed.AddApplication(t, project, "other", 0)
		scope := store.MatchScope{ProjectID: project, ApplicationID: app.ID}

		alpha := NewCertificate(app, "alpha")
		env, prod := "env", "prod"
		alpha.Metadata = []models.MetadataFilter{{Key: env, Value: &prod}}
		beta := NewCertificate(app, "beta")
		beta.ProfileID = &app.ProfileIDs[0]
		expired := NewCertificate(app, "expired")
		expired.NotAfter = time.Now().Add(-time.Hour)
		revoked := NewCertificate(app, "revoked")
		revoked.Status = models.CertificateRevoked
		deleted := NewCertificate(app, "deleted")
		deletedAt := time.Now()
		deleted.DeletedAt = &deletedAt
		elsewhere := NewCertificate(other, "elsewhere")
		for _, c := range []CertificateFixture{alpha, beta, expired, revoked, deleted, elsewhere} {
			seed.AddStandaloneCertificate(t, c)
		}

		everyOrder := &models.Filters{CertificateOrderIDs: []uuid.UUID{alpha.OrderID, beta.OrderID, expired.OrderID, revoked.OrderID, deleted.OrderID, elsewhere.OrderID}}
		found, err := s.MatchCertificates(t.Context(), everyOrder, scope, nil, 0, 0)
		require.NoError(t, err)
		require.Equal(t, []uuid.UUID{alpha.ID, beta.ID}, matchedIDs(found))
		require.Equal(t, "alpha", found[0].CommonName)
		require.Equal(t, alpha.OrderID, found[0].OrderID)
		require.Equal(t, "match-profile-1", *found[1].ProfileName)

		count, err := s.CountMatchingCertificates(t.Context(), everyOrder, scope, nil)
		require.NoError(t, err)
		require.Equal(t, 2, count)

		paged, err := s.MatchCertificates(t.Context(), everyOrder, scope, nil, 1, 1)
		require.NoError(t, err)
		require.Equal(t, []uuid.UUID{beta.ID}, matchedIDs(paged))

		byProfile, err := s.MatchCertificates(t.Context(), &models.Filters{ProfileIDs: app.ProfileIDs}, scope, nil, 0, 0)
		require.NoError(t, err)
		require.Equal(t, []uuid.UUID{beta.ID}, matchedIDs(byProfile))

		byMetadata, err := s.MatchCertificates(t.Context(), &models.Filters{Metadata: []models.MetadataFilter{{Key: env, Value: &prod}}}, scope, nil, 0, 0)
		require.NoError(t, err)
		require.Equal(t, []uuid.UUID{alpha.ID}, matchedIDs(byMetadata))

		byKey, err := s.MatchCertificates(t.Context(), &models.Filters{Metadata: []models.MetadataFilter{{Key: env}}}, scope, nil, 0, 0)
		require.NoError(t, err)
		require.Equal(t, []uuid.UUID{alpha.ID}, matchedIDs(byKey))

		none, err := s.MatchCertificates(t.Context(), &models.Filters{Metadata: []models.MetadataFilter{}}, scope, nil, 0, 0)
		require.NoError(t, err)
		require.Empty(t, none)

		read := &casl.RuleFilters{Allow: []casl.FieldFilters{{"commonName": {{Operator: "LIKE", Value: "be*", IsPattern: true}}}}}
		readable, err := s.MatchCertificates(t.Context(), everyOrder, scope, read, 0, 0)
		require.NoError(t, err)
		require.Equal(t, []uuid.UUID{beta.ID}, matchedIDs(readable))

		forbid := &casl.RuleFilters{Forbid: []casl.FieldFilters{{"commonName": {{Operator: "!=", Value: "alpha", IsInverted: true}}}}}
		allowedIDs, err := s.ReadableCertificateIDs(t.Context(), project, []uuid.UUID{alpha.ID, beta.ID, uuid.New()}, forbid)
		require.NoError(t, err)
		require.Equal(t, []uuid.UUID{beta.ID}, allowedIDs)
	})

	t.Run("LatestCertificatesByOrderIDs prefers a live certificate, then the newest", func(t *testing.T) {
		project := seed.NewProject(t)
		app := seed.AddApplication(t, project, "orders", 0)
		old := NewCertificate(app, "old")
		renewed := NewCertificate(app, "renewed")
		renewed.OrderID = old.OrderID
		renewed.NotBefore = old.NotBefore.Add(time.Minute)
		gone := NewCertificate(app, "gone")
		gone.OrderID = old.OrderID
		gone.NotBefore = old.NotBefore.Add(time.Hour)
		goneAt := time.Now()
		gone.DeletedAt = &goneAt
		for _, c := range []CertificateFixture{old, renewed, gone} {
			seed.AddStandaloneCertificate(t, c)
		}
		orders, err := s.LatestCertificatesByOrderIDs(t.Context(), store.MatchScope{ProjectID: project, ApplicationID: app.ID}, []uuid.UUID{old.OrderID, uuid.New()}, nil)
		require.NoError(t, err)
		require.Equal(t, []models.CertificateOrder{{OrderID: old.OrderID, CommonName: "renewed"}}, orders)
	})

	t.Run("links are added, listed and removed, and filters are stored", func(t *testing.T) {
		project := seed.NewProject(t)
		app := seed.AddApplication(t, project, "links", 0)
		sync := NewSync(project, "linker", models.DestAzureKeyVault, time.Now().UTC())
		sync.ApplicationID = &app.ID
		sync = seed.AddSync(t, sync)
		first, second := NewCertificate(app, "first"), NewCertificate(app, "second")
		seed.AddStandaloneCertificate(t, first)
		seed.AddStandaloneCertificate(t, second)

		require.NoError(t, s.AddLinks(t.Context(), sync.ID, []uuid.UUID{first.ID, second.ID}))
		links, err := s.ListLinks(t.Context(), sync.ID)
		require.NoError(t, err)
		require.Len(t, links, 2)
		require.Equal(t, string(models.CertificateSyncPending), *links[0].SyncStatus)

		require.NoError(t, s.RemoveLinks(t.Context(), sync.ID, []uuid.UUID{first.ID}))
		links, err = s.ListLinks(t.Context(), sync.ID)
		require.NoError(t, err)
		require.Len(t, links, 1)
		require.Equal(t, second.ID, *links[0].CertificateID)

		found, err := s.FindCertificates(t.Context(), project, []uuid.UUID{first.ID, uuid.New()})
		require.NoError(t, err)
		require.Len(t, found, 1)
		require.Equal(t, first.OrderID, found[0].OrderID)

		filters := &models.Filters{CertificateOrderIDs: []uuid.UUID{second.OrderID}}
		require.NoError(t, s.UpdateFilters(t.Context(), sync.ID, filters))
		stored, err := s.FindByID(t.Context(), sync.ID)
		require.NoError(t, err)
		require.Equal(t, filters, stored.Filters)
	})

	t.Run("FindApplication and ApplicationProfileIDs", func(t *testing.T) {
		project := seed.NewProject(t)
		app := seed.AddApplication(t, project, "lookup", 2)
		got, err := s.FindApplication(t.Context(), app.ID)
		require.NoError(t, err)
		require.Equal(t, app.Application, *got)
		missing, err := s.FindApplication(t.Context(), uuid.New())
		require.NoError(t, err)
		require.Nil(t, missing)
		profiles, err := s.ApplicationProfileIDs(t.Context(), app.ID)
		require.NoError(t, err)
		require.ElementsMatch(t, app.ProfileIDs, profiles)
	})
}
