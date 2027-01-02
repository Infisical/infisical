package testing

import (
	"encoding/json"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/stretchr/testify/require"

	"github.com/infisical/api/internal/domain/certificates/pkiinstallation/models"
	"github.com/infisical/api/internal/domain/certificates/pkiinstallation/store"
)

// Seeder writes the rows the contract reads, the way discovery scans would.
type Seeder interface {
	NewProject(t *testing.T) string
	AddInstallation(t *testing.T, in models.Installation, credentials []byte)
	AddCertificate(t *testing.T, project string, installationID uuid.UUID, c models.LinkedCertificate)
	AddDiscovery(t *testing.T, project string, installationID uuid.UUID, name string, lastScannedAt time.Time) uuid.UUID
}

func NewInstallation(project, name string, details map[string]any, lastSeen time.Time) models.Installation {
	raw, _ := json.Marshal(details)
	n := name
	return models.Installation{
		ID: uuid.New(), ProjectID: project, LocationType: models.LocationKeystore, LocationDetails: raw,
		LocationFingerprint: uuid.NewString(), Name: &n, Type: "unknown", LastSeenAt: lastSeen, CreatedAt: lastSeen, UpdatedAt: lastSeen,
	}
}

func NewCertificate(commonName string, lastSeen time.Time) models.LinkedCertificate {
	cn, serial, status := commonName, uuid.NewString(), "active"
	notBefore, notAfter := lastSeen.Add(-time.Hour), lastSeen.Add(24*time.Hour)
	return models.LinkedCertificate{
		CertificateID: uuid.New(), FirstSeenAt: lastSeen, LastSeenAt: lastSeen, CommonName: &cn, SerialNumber: &serial,
		Status: &status, NotBefore: &notBefore, NotAfter: &notAfter, FriendlyName: &cn,
	}
}

func listedIDs(in []*models.Listed) []uuid.UUID {
	out := []uuid.UUID{}
	for _, l := range in {
		out = append(out, l.ID)
	}
	return out
}

func RunStoreContract(t *testing.T, s store.Store, seed Seeder) {
	t.Helper()
	base := time.Now().UTC().Truncate(time.Millisecond)

	t.Run("FindByID returns nil for an unknown installation", func(t *testing.T) {
		got, err := s.FindByID(t.Context(), uuid.New())
		require.NoError(t, err)
		require.Nil(t, got)
		detail, err := s.FindDetail(t.Context(), uuid.New())
		require.NoError(t, err)
		require.Nil(t, detail)
	})

	t.Run("FindByID reports a saved password without returning it", func(t *testing.T) {
		project := seed.NewProject(t)
		in := NewInstallation(project, "host:/etc/ssl/ks.p12", map[string]any{"format": "pkcs12"}, base)
		seed.AddInstallation(t, in, []byte("ciphertext"))
		got, err := s.FindByID(t.Context(), in.ID)
		require.NoError(t, err)
		require.True(t, got.HasKeystorePassword)
		require.Equal(t, "host:/etc/ssl/ks.p12", *got.Name)
		require.JSONEq(t, `{"format":"pkcs12"}`, string(got.LocationDetails))
	})

	t.Run("List filters, searches literally and pages newest first", func(t *testing.T) {
		project := seed.NewProject(t)
		other := seed.NewProject(t)
		oldest := NewInstallation(project, "alpha", map[string]any{"hostname": "web-1.internal"}, base)
		middle := NewInstallation(project, "beta", map[string]any{"filePath": "/etc/100%_certs"}, base.Add(time.Minute))
		newest := NewInstallation(project, "gamma", map[string]any{"clusterName": "prod"}, base.Add(2*time.Minute))
		for _, in := range []models.Installation{oldest, middle, newest} {
			seed.AddInstallation(t, in, nil)
		}
		seed.AddInstallation(t, NewInstallation(other, "alpha", nil, base), nil)

		older := NewCertificate("older.example.com", base)
		latest := NewCertificate("latest.example.com", base.Add(time.Hour))
		seed.AddCertificate(t, project, oldest.ID, older)
		seed.AddCertificate(t, project, oldest.ID, latest)
		seed.AddDiscovery(t, project, oldest.ID, "first-job", base)
		discoveryID := seed.AddDiscovery(t, project, oldest.ID, "latest-job", base.Add(time.Hour))
		seed.AddDiscovery(t, project, middle.ID, "first-job-2", base)

		all, err := s.List(t.Context(), store.ListFilter{ProjectID: project}, 0, 10)
		require.NoError(t, err)
		require.Equal(t, []uuid.UUID{newest.ID, middle.ID, oldest.ID}, listedIDs(all))
		require.Equal(t, 2, all[2].CertificatesCount)
		require.Equal(t, "latest.example.com", *all[2].PrimaryCertName)
		require.Equal(t, "latest-job", *all[2].DiscoveryName)
		require.Zero(t, all[0].CertificatesCount)
		require.Nil(t, all[0].PrimaryCertName)
		require.Nil(t, all[0].DiscoveryName)

		page, err := s.List(t.Context(), store.ListFilter{ProjectID: project}, 1, 1)
		require.NoError(t, err)
		require.Equal(t, []uuid.UUID{middle.ID}, listedIDs(page))
		count, err := s.Count(t.Context(), store.ListFilter{ProjectID: project})
		require.NoError(t, err)
		require.Equal(t, 3, count)

		for search, want := range map[string][]uuid.UUID{
			"WEB-1": {oldest.ID}, "GAM": {newest.ID}, "100%_": {middle.ID}, "1_0": {}, "%": {middle.ID},
		} {
			got, err := s.List(t.Context(), store.ListFilter{ProjectID: project, Search: search}, 0, 10)
			require.NoError(t, err)
			require.Equal(t, want, listedIDs(got), search)
			count, err := s.Count(t.Context(), store.ListFilter{ProjectID: project, Search: search})
			require.NoError(t, err)
			require.Equal(t, len(want), count, search)
		}

		byDiscovery, err := s.List(t.Context(), store.ListFilter{ProjectID: project, DiscoveryID: &discoveryID}, 0, 10)
		require.NoError(t, err)
		require.Equal(t, []uuid.UUID{oldest.ID}, listedIDs(byDiscovery))
		byCert, err := s.List(t.Context(), store.ListFilter{ProjectID: project, CertificateID: &older.CertificateID}, 0, 10)
		require.NoError(t, err)
		require.Equal(t, []uuid.UUID{oldest.ID}, listedIDs(byCert))
		count, err = s.Count(t.Context(), store.ListFilter{ProjectID: project, CertificateID: &older.CertificateID})
		require.NoError(t, err)
		require.Equal(t, 1, count)
	})

	t.Run("FindDetail lists linked certificates, latest seen first", func(t *testing.T) {
		project := seed.NewProject(t)
		in := NewInstallation(project, "detail", map[string]any{"connectionId": uuid.NewString()}, base)
		seed.AddInstallation(t, in, nil)
		first := NewCertificate("first.example.com", base)
		second := NewCertificate("second.example.com", base.Add(time.Minute))
		seed.AddCertificate(t, project, in.ID, first)
		seed.AddCertificate(t, project, in.ID, second)
		seed.AddDiscovery(t, project, in.ID, "job", base)

		got, err := s.FindDetail(t.Context(), in.ID)
		require.NoError(t, err)
		require.Equal(t, "job", *got.DiscoveryName)
		require.Len(t, got.Certificates, 2)
		require.Equal(t, second.CertificateID, got.Certificates[0].CertificateID)
		require.Equal(t, "second.example.com", *got.Certificates[0].CommonName)
		require.Equal(t, "active", *got.Certificates[0].Status)
		require.Nil(t, got.Certificates[0].DeletedAt)
	})

	t.Run("Update sets the name and sets then clears the password", func(t *testing.T) {
		project := seed.NewProject(t)
		in := NewInstallation(project, "before", nil, base)
		seed.AddInstallation(t, in, nil)

		name := "after"
		got, err := s.Update(t.Context(), in.ID, store.Update{Name: &name})
		require.NoError(t, err)
		require.Equal(t, "after", *got.Name)
		require.False(t, got.HasKeystorePassword)

		got, err = s.Update(t.Context(), in.ID, store.Update{SetCredentials: true, Credentials: []byte("ciphertext")})
		require.NoError(t, err)
		require.True(t, got.HasKeystorePassword)
		require.Equal(t, "after", *got.Name)

		got, err = s.Update(t.Context(), in.ID, store.Update{SetCredentials: true})
		require.NoError(t, err)
		require.False(t, got.HasKeystorePassword)
	})

	t.Run("Delete removes the installation", func(t *testing.T) {
		project := seed.NewProject(t)
		in := NewInstallation(project, "doomed", nil, base)
		kept := NewInstallation(project, "kept", nil, base)
		seed.AddInstallation(t, in, nil)
		seed.AddInstallation(t, kept, nil)
		seed.AddCertificate(t, project, in.ID, NewCertificate("doomed.example.com", base))

		require.NoError(t, s.Delete(t.Context(), in.ID))
		gone, err := s.FindByID(t.Context(), in.ID)
		require.NoError(t, err)
		require.Nil(t, gone)
		still, err := s.FindByID(t.Context(), kept.ID)
		require.NoError(t, err)
		require.NotNil(t, still)
	})
}

// FakeSeeder seeds a FakeStore for the contract.
type FakeSeeder struct{ Store *FakeStore }

func (FakeSeeder) NewProject(*testing.T) string { return uuid.NewString() }

func (s FakeSeeder) AddInstallation(_ *testing.T, in models.Installation, credentials []byte) {
	s.Store.AddInstallation(in, credentials)
}

func (s FakeSeeder) AddCertificate(_ *testing.T, _ string, installationID uuid.UUID, c models.LinkedCertificate) {
	s.Store.AddCertificate(installationID, c)
}

func (s FakeSeeder) AddDiscovery(_ *testing.T, _ string, installationID uuid.UUID, name string, lastScannedAt time.Time) uuid.UUID {
	id := uuid.New()
	s.Store.AddDiscovery(installationID, id, name, lastScannedAt)
	return id
}
