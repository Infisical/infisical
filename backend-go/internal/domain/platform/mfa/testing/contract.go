package mfatest

import (
	"context"
	"testing"

	"github.com/google/uuid"
	"github.com/stretchr/testify/require"

	"github.com/infisical/api/internal/domain/platform/mfa/models"
	"github.com/infisical/api/internal/domain/platform/mfa/store"
)

// RunStoreContract checks the behavior every store.Store shares. newUser returns a stored user id.
func RunStoreContract(t *testing.T, s store.Store, newUser func(t *testing.T) string) {
	ctx := context.Background()
	cipher := FakeCipher{}

	t.Run("returns nil for factors that do not exist", func(t *testing.T) {
		userID := newUser(t)
		factor, err := s.FindTotp(ctx, userID)
		require.NoError(t, err)
		require.Nil(t, factor)
		codes, err := s.FindRecoveryCodes(ctx, userID)
		require.NoError(t, err)
		require.Nil(t, codes)
		count, err := s.CountWebAuthnCredentials(ctx, userID)
		require.NoError(t, err)
		require.Zero(t, count)
	})

	t.Run("an authenticator counts only once verified and is gone once deleted", func(t *testing.T) {
		userID := newUser(t)
		inserted, err := s.InsertTotp(ctx, userID, []byte("sealed-secret"))
		require.NoError(t, err)
		verified, err := s.HasVerifiedTotp(ctx, userID)
		require.NoError(t, err)
		require.False(t, verified)

		require.NoError(t, inserted.MarkVerified())
		require.NoError(t, s.SaveTotpVerified(ctx, inserted))
		found, err := s.FindTotp(ctx, userID)
		require.NoError(t, err)
		require.True(t, found.IsVerified())
		require.Equal(t, []byte("sealed-secret"), found.Record().EncryptedSecret)
		verified, err = s.HasVerifiedTotp(ctx, userID)
		require.NoError(t, err)
		require.True(t, verified)

		require.NoError(t, s.DeleteTotp(ctx, userID))
		found, err = s.FindTotp(ctx, userID)
		require.NoError(t, err)
		require.Nil(t, found)
	})

	t.Run("a new recovery code set replaces the old one and a spent code is saved", func(t *testing.T) {
		userID, otherID := newUser(t), newUser(t)
		first, _, err := models.GenerateRecoveryCodes(userID, cipher)
		require.NoError(t, err)
		require.NoError(t, s.ReplaceRecoveryCodes(ctx, first))
		other, _, err := models.GenerateRecoveryCodes(otherID, cipher)
		require.NoError(t, err)
		require.NoError(t, s.ReplaceRecoveryCodes(ctx, other))

		second, codes, err := models.GenerateRecoveryCodes(userID, cipher)
		require.NoError(t, err)
		require.NoError(t, s.ReplaceRecoveryCodes(ctx, second))

		stored, err := s.FindRecoveryCodesForUpdate(ctx, userID)
		require.NoError(t, err)
		storedCodes, err := stored.Codes(cipher)
		require.NoError(t, err)
		require.Equal(t, codes, storedCodes)

		require.NoError(t, stored.Consume(codes[0], cipher))
		require.NoError(t, s.SaveRecoveryCodes(ctx, stored))
		stored, err = s.FindRecoveryCodes(ctx, userID)
		require.NoError(t, err)
		storedCodes, err = stored.Codes(cipher)
		require.NoError(t, err)
		require.Equal(t, codes[1:], storedCodes)

		require.NoError(t, s.DeleteRecoveryCodes(ctx, userID))
		stored, err = s.FindRecoveryCodes(ctx, userID)
		require.NoError(t, err)
		require.Nil(t, stored)
		kept, err := s.FindRecoveryCodes(ctx, otherID)
		require.NoError(t, err)
		require.NotNil(t, kept)
	})
}

// NewUserID is a user id for the in-memory store, which keeps no users.
func NewUserID(*testing.T) string { return uuid.NewString() }
