package pkisynctest

import (
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/stretchr/testify/require"

	"github.com/infisical/api/internal/domain/certificates/pkisync/models"
	"github.com/infisical/api/internal/domain/certificates/pkisync/store"
)

// Seeder writes fixtures into the store under test. AddSync may replace ConnectionID and fills
// ConnectionName/ConnectionApp from the connection it creates.
type Seeder interface {
	NewProject(t *testing.T) string
	AddSync(t *testing.T, s models.Sync) models.Sync
	AddCertificate(t *testing.T, project string, c LinkedCertificate)
	// AddApplication creates an application in the project with profiles certificate profiles attached,
	// each with the slug "<name>-profile-<n>".
	AddApplication(t *testing.T, project, name string, profiles int) ApplicationFixture
	AddStandaloneCertificate(t *testing.T, c CertificateFixture)
}

// NewSync returns a project-scoped sync fixture.
func NewSync(project, name string, dest models.Destination, createdAt time.Time) models.Sync {
	return models.Sync{
		ID: uuid.New(), Name: name, Destination: dest, IsAutoSyncEnabled: true, ProjectID: project,
		DestinationConfig: map[string]any{"vaultBaseUrl": "https://example.vault.azure.net"},
		SyncOptions:       map[string]any{"canRemoveCertificates": true},
		ConnectionID:      uuid.New(), ConnectionName: "conn-" + uuid.NewString()[:8], ConnectionApp: "azure-key-vault",
		CreatedAt: createdAt, UpdatedAt: createdAt,
	}
}

// NewLink returns a certificate link fixture for sync.
func NewLink(syncID uuid.UUID, commonName string, createdAt time.Time) LinkedCertificate {
	serial := uuid.NewString()[:16]
	orderID := uuid.New()
	notAfter := createdAt.Add(24 * time.Hour)
	status := "active"
	return LinkedCertificate{SyncedCertificate: models.SyncedCertificate{
		ID: uuid.New(), SyncID: syncID, CertificateID: uuid.New(), CreatedAt: createdAt, UpdatedAt: createdAt,
		SerialNumber: &serial, CommonName: &commonName, OrderID: &orderID, CertificateStatus: &status,
		NotBefore: &createdAt, NotAfter: &notAfter,
	}}
}

// RunStoreContract is the behaviour every store.Store must have.
func RunStoreContract(t *testing.T, s store.Store, seed Seeder) {
	t.Helper()
	runCertificateContract(t, s, seed)
	base := time.Now().UTC().Truncate(time.Millisecond)

	t.Run("MarkSyncPending sets the status and clears the message", func(t *testing.T) {
		project := seed.NewProject(t)
		in := NewSync(project, "pending-me", models.DestAzureKeyVault, base)
		failed, message := "failed", "boom"
		in.LastSync.Status, in.LastSync.Message = &failed, &message
		in = seed.AddSync(t, in)
		require.NoError(t, s.MarkSyncPending(t.Context(), in.ID))
		got, err := s.FindByID(t.Context(), in.ID)
		require.NoError(t, err)
		require.Equal(t, "pending", *got.LastSync.Status)
		require.Nil(t, got.LastSync.Message)
	})

	t.Run("FindByID returns nil for an unknown sync", func(t *testing.T) {
		got, err := s.FindByID(t.Context(), uuid.New())
		require.NoError(t, err)
		require.Nil(t, got)
	})

	t.Run("FindByID returns the sync with its filters and connection", func(t *testing.T) {
		project := seed.NewProject(t)
		in := NewSync(project, "find-me", models.DestAzureKeyVault, base)
		orderID := uuid.New()
		value := "prod"
		in.Filters = &models.Filters{CertificateOrderIDs: []uuid.UUID{orderID}, Metadata: []models.MetadataFilter{{Key: "env", Value: &value}}}
		in = seed.AddSync(t, in)
		got, err := s.FindByID(t.Context(), in.ID)
		require.NoError(t, err)
		require.NotNil(t, got)
		require.Equal(t, "find-me", got.Name)
		require.Equal(t, models.DestAzureKeyVault, got.Destination)
		require.Equal(t, in.ConnectionName, got.ConnectionName)
		require.Equal(t, in.ConnectionApp, got.ConnectionApp)
		require.Equal(t, "https://example.vault.azure.net", got.DestinationConfig["vaultBaseUrl"])
		require.NotNil(t, got.Filters)
		require.Equal(t, []uuid.UUID{orderID}, got.Filters.CertificateOrderIDs)
		require.Nil(t, got.Filters.ProfileIDs)
		require.Equal(t, "env", got.Filters.Metadata[0].Key)
		require.Nil(t, got.SubscriberName)
	})

	t.Run("List narrows by project, application and destination", func(t *testing.T) {
		project := seed.NewProject(t)
		other := seed.NewProject(t)
		a := seed.AddSync(t, NewSync(project, "a", models.DestAzureKeyVault, base))
		b := seed.AddSync(t, NewSync(project, "b", models.DestChef, base.Add(time.Second)))
		seed.AddSync(t, NewSync(other, "c", models.DestAzureKeyVault, base))

		all, err := s.List(t.Context(), store.ListFilter{ProjectID: project})
		require.NoError(t, err)
		require.ElementsMatch(t, []uuid.UUID{a.ID, b.ID}, ids(all))

		dest := models.DestChef
		chef, err := s.List(t.Context(), store.ListFilter{ProjectID: project, Destination: &dest})
		require.NoError(t, err)
		require.Equal(t, []uuid.UUID{b.ID}, ids(chef))

		app := uuid.New()
		none, err := s.List(t.Context(), store.ListFilter{ProjectID: project, ApplicationID: &app})
		require.NoError(t, err)
		require.Empty(t, none)
	})

	t.Run("List narrows by ids", func(t *testing.T) {
		project := seed.NewProject(t)
		a := seed.AddSync(t, NewSync(project, "by-id-a", models.DestChef, base))
		seed.AddSync(t, NewSync(project, "by-id-b", models.DestChef, base))
		got, err := s.List(t.Context(), store.ListFilter{ProjectID: project, IDs: []uuid.UUID{a.ID, uuid.New()}})
		require.NoError(t, err)
		require.Equal(t, []uuid.UUID{a.ID}, ids(got))
	})

	t.Run("Delete removes the sync and its certificate links", func(t *testing.T) {
		project := seed.NewProject(t)
		sy := seed.AddSync(t, NewSync(project, "doomed", models.DestChef, base))
		kept := seed.AddSync(t, NewSync(project, "kept", models.DestChef, base))
		seed.AddCertificate(t, project, NewLink(sy.ID, "doomed.example.com", base))
		seed.AddCertificate(t, project, NewLink(kept.ID, "kept.example.com", base))

		require.NoError(t, s.LockProjectDeletes(t.Context(), project))
		deleted, err := s.Delete(t.Context(), sy.ID)
		require.NoError(t, err)
		require.True(t, deleted)

		gone, err := s.FindByID(t.Context(), sy.ID)
		require.NoError(t, err)
		require.Nil(t, gone)
		_, total, err := s.ListCertificates(t.Context(), sy.ID, 0, 10)
		require.NoError(t, err)
		require.Zero(t, total)
		_, total, err = s.ListCertificates(t.Context(), kept.ID, 0, 10)
		require.NoError(t, err)
		require.Equal(t, 1, total)

		again, err := s.Delete(t.Context(), sy.ID)
		require.NoError(t, err)
		require.False(t, again)
	})

	t.Run("ListCertificates pages live links, default first then newest", func(t *testing.T) {
		project := seed.NewProject(t)
		sy := seed.AddSync(t, NewSync(project, "certs", models.DestAwsElasticLoadBalancer, base))
		oldest := NewLink(sy.ID, "oldest.example.com", base)
		oldest.Metadata = map[string]any{"isDefault": true}
		middle := NewLink(sy.ID, "middle.example.com", base.Add(time.Minute))
		newest := NewLink(sy.ID, "newest.example.com", base.Add(2*time.Minute))
		deleted := NewLink(sy.ID, "deleted.example.com", base.Add(3*time.Minute))
		deleted.Deleted = true
		for _, l := range []LinkedCertificate{oldest, middle, newest, deleted} {
			seed.AddCertificate(t, project, l)
		}

		got, total, err := s.ListCertificates(t.Context(), sy.ID, 0, 10)
		require.NoError(t, err)
		require.Equal(t, 3, total)
		require.Equal(t, []uuid.UUID{oldest.ID, newest.ID, middle.ID}, linkIDs(got))
		require.Equal(t, "newest.example.com", *got[1].CommonName)
		require.Equal(t, "certs", *got[1].SyncName)
		require.Equal(t, string(models.DestAwsElasticLoadBalancer), *got[1].SyncDestination)
		require.Equal(t, models.CertificateSyncPending, got[1].SyncStatus())

		page, total, err := s.ListCertificates(t.Context(), sy.ID, 1, 1)
		require.NoError(t, err)
		require.Equal(t, 3, total)
		require.Equal(t, []uuid.UUID{newest.ID}, linkIDs(page))
	})
}

func ids(syncs []*models.Sync) []uuid.UUID {
	out := make([]uuid.UUID, 0, len(syncs))
	for _, s := range syncs {
		out = append(out, s.ID)
	}
	return out
}

func linkIDs(certs []models.SyncedCertificate) []uuid.UUID {
	out := make([]uuid.UUID, 0, len(certs))
	for _, c := range certs {
		out = append(out, c.ID)
	}
	return out
}
