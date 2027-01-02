package agentproxycatest

import (
	"context"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/stretchr/testify/require"

	"github.com/infisical/api/internal/domain/agentvault/agentproxyca/models"
	"github.com/infisical/api/internal/domain/agentvault/agentproxyca/store"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

// RunStoreContract checks a Store. newOrg returns the id of an organization with no root CA.
func RunStoreContract(t *testing.T, s store.Store, newOrg func(t *testing.T) uuid.UUID) {
	t.Helper()
	ctx := context.Background()

	t.Run("an org without a root CA finds nothing", func(t *testing.T) {
		found, err := s.FindByOrg(ctx, newOrg(t), pgtx.Replica)
		require.NoError(t, err)
		require.Nil(t, found)
	})

	t.Run("create then find round-trips every field", func(t *testing.T) {
		orgID := newOrg(t)
		issuedAt := time.Date(2026, 5, 1, 12, 0, 0, 123_000_000, time.UTC)
		in := &models.Config{
			OrgID: orgID, RootCaKeyAlgorithm: models.KeyAlgorithm, RootCaIssuedAt: issuedAt,
			RootCaExpiration: issuedAt.AddDate(10, 0, 0), RootCaSerialNumber: "7f01",
			EncryptedRootCaCertificate: []byte("certificate"), EncryptedRootCaPrivateKey: []byte("key"),
		}
		created, err := s.Create(ctx, in)
		require.NoError(t, err)
		require.NotEqual(t, uuid.Nil, created.ID)

		found, err := s.FindByOrg(ctx, orgID, pgtx.Primary)
		require.NoError(t, err)
		require.NotNil(t, found)
		require.Equal(t, created.ID, found.ID)
		require.Equal(t, orgID, found.OrgID)
		require.Equal(t, models.KeyAlgorithm, found.RootCaKeyAlgorithm)
		require.True(t, issuedAt.Equal(found.RootCaIssuedAt))
		require.True(t, in.RootCaExpiration.Equal(found.RootCaExpiration))
		require.Equal(t, "7f01", found.RootCaSerialNumber)
		require.Equal(t, []byte("certificate"), found.EncryptedRootCaCertificate)
		require.Equal(t, []byte("key"), found.EncryptedRootCaPrivateKey)

		other, err := s.FindByOrg(ctx, newOrg(t), pgtx.Primary)
		require.NoError(t, err)
		require.Nil(t, other)
	})
}
