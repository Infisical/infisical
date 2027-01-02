package kmipservertest

import (
	"testing"

	"github.com/google/uuid"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"github.com/infisical/api/internal/domain/kms/kmipserver/models"
	"github.com/infisical/api/internal/domain/kms/kmipserver/store"
)

// RunStoreContract is what every Store implementation must do. orgID and otherOrgID are existing
// organizations with no KMIP servers.
func RunStoreContract(t *testing.T, s store.Store, orgID, otherOrgID uuid.UUID) {
	t.Helper()
	ctx := t.Context()
	text := func(v string) *string { return &v }

	created, err := s.Create(ctx, &models.Server{OrgID: orgID, Name: "edge", HostnamesOrIPs: text("kmip.example.com"), TTL: text("30d"), KeyAlgorithm: text("RSA_2048")})
	require.NoError(t, err)
	assert.NotEqual(t, uuid.Nil, created.ID)
	assert.Zero(t, created.TokenVersion)
	assert.Equal(t, "30d", created.CertificateTTL())
	assert.False(t, created.CreatedAt.IsZero())

	t.Run("a name is unique within an organization", func(t *testing.T) {
		_, err := s.Create(ctx, &models.Server{OrgID: orgID, Name: "edge"})
		require.ErrorIs(t, err, store.ErrNameTaken)
		other, err := s.Create(ctx, &models.Server{OrgID: otherOrgID, Name: "edge"})
		require.NoError(t, err)
		assert.Nil(t, other.HostnamesOrIPs)
		assert.False(t, other.CanConnect())
		assert.Equal(t, models.DefaultTTL, other.CertificateTTL())
	})

	t.Run("lookups are scoped", func(t *testing.T) {
		found, err := s.FindByID(ctx, created.ID)
		require.NoError(t, err)
		require.NotNil(t, found)
		assert.Equal(t, "edge", found.Name)

		found, err = s.FindInOrg(ctx, orgID, created.ID)
		require.NoError(t, err)
		require.NotNil(t, found)

		found, err = s.FindInOrg(ctx, otherOrgID, created.ID)
		require.NoError(t, err)
		assert.Nil(t, found)

		found, err = s.FindByID(ctx, uuid.New())
		require.NoError(t, err)
		assert.Nil(t, found)

		listed, err := s.ListByOrg(ctx, orgID)
		require.NoError(t, err)
		require.Len(t, listed, 1)
		assert.Equal(t, created.ID, listed[0].ID)
	})

	t.Run("update changes only what is given", func(t *testing.T) {
		updated, err := s.Update(ctx, created.ID, models.Changes{HostnamesOrIPs: text("10.0.0.1")})
		require.NoError(t, err)
		assert.Equal(t, "10.0.0.1", *updated.HostnamesOrIPs)
		assert.Equal(t, "30d", *updated.TTL)
		assert.Equal(t, "RSA_2048", *updated.KeyAlgorithm)

		updated, err = s.Update(ctx, created.ID, models.Changes{SetTTL: true})
		require.NoError(t, err)
		assert.Nil(t, updated.TTL, "a TTL can be cleared")
		assert.Equal(t, "10.0.0.1", *updated.HostnamesOrIPs)

		missing, err := s.Update(ctx, uuid.New(), models.Changes{KeyAlgorithm: text("RSA_4096")})
		require.NoError(t, err)
		assert.Nil(t, missing)
	})

	t.Run("token version only goes up", func(t *testing.T) {
		bumped, err := s.BumpTokenVersion(ctx, created.ID)
		require.NoError(t, err)
		assert.Equal(t, 1, bumped.TokenVersion)
		bumped, err = s.BumpTokenVersion(ctx, created.ID)
		require.NoError(t, err)
		assert.Equal(t, 2, bumped.TokenVersion)
		missing, err := s.BumpTokenVersion(ctx, uuid.New())
		require.NoError(t, err)
		assert.Nil(t, missing)
	})

	t.Run("delete", func(t *testing.T) {
		deleted, err := s.Delete(ctx, created.ID)
		require.NoError(t, err)
		assert.Equal(t, created.ID, deleted.ID)
		found, err := s.FindByID(ctx, created.ID)
		require.NoError(t, err)
		assert.Nil(t, found)
		again, err := s.Delete(ctx, created.ID)
		require.NoError(t, err)
		assert.Nil(t, again)
	})
}
