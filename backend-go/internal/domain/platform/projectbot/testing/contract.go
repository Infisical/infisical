package projectbottest

import (
	"testing"

	"github.com/google/uuid"
	"github.com/stretchr/testify/require"

	"github.com/infisical/api/internal/domain/platform/projectbot/models"
	"github.com/infisical/api/internal/domain/platform/projectbot/store"
)

type Fixtures struct {
	ProjectID func(*testing.T) string
	Sender    func(*testing.T) (uuid.UUID, string)
}

func RunStoreContract(t *testing.T, s store.Store, fixtures Fixtures) {
	t.Helper()
	t.Run("missing lookups and writes", func(t *testing.T) {
		ctx, projectID := t.Context(), fixtures.ProjectID(t)
		bot := newBot(t, projectID)
		got, err := s.FindByID(ctx, bot.ID().String())
		require.NoError(t, err)
		require.Nil(t, got)
		got, err = s.FindByProject(ctx, projectID)
		require.NoError(t, err)
		require.Nil(t, got)
		got, err = s.SaveActivation(ctx, bot)
		require.NoError(t, err)
		require.Nil(t, got)
		got, err = s.SaveRotatedKeys(ctx, bot)
		require.NoError(t, err)
		require.Nil(t, got)
	})
	t.Run("one bot per project", func(t *testing.T) {
		ctx, projectID := t.Context(), fixtures.ProjectID(t)
		bot := newBot(t, projectID)
		created, err := s.CreateIfMissing(ctx, bot)
		require.NoError(t, err)
		require.Equal(t, bot.ID(), created.ID())
		require.Equal(t, bot.PrivateKey(), created.PrivateKey())
		require.False(t, created.Record().CreatedAt.IsZero())
		require.False(t, created.Record().UpdatedAt.IsZero())
		again, err := s.CreateIfMissing(ctx, newBot(t, projectID))
		require.NoError(t, err)
		require.Equal(t, created.Record(), again.Record())
		got, err := s.FindByID(ctx, bot.ID().String())
		require.NoError(t, err)
		require.Equal(t, created.Record(), got.Record())
	})
	t.Run("activation, rotation, sender lookup and deactivation", func(t *testing.T) {
		ctx, projectID := t.Context(), fixtures.ProjectID(t)
		sender, publicKey := fixtures.Sender(t)
		bot := newBot(t, projectID)
		_, err := s.CreateIfMissing(ctx, bot)
		require.NoError(t, err)
		key := models.ProjectKey{Ciphertext: "ciphertext", Nonce: "nonce"}
		require.NoError(t, bot.Activate(key, sender))
		saved, err := s.SaveActivation(ctx, bot)
		require.NoError(t, err)
		require.Equal(t, key.Ciphertext, *saved.Record().Ciphertext)
		require.Equal(t, sender, *saved.Record().SenderID)
		require.Equal(t, bot.PrivateKey(), saved.PrivateKey())
		got, err := s.FindByProject(ctx, projectID)
		require.NoError(t, err)
		storedKey, senderPublic, err := got.ActiveKey()
		require.NoError(t, err)
		require.Equal(t, key, storedKey)
		require.Equal(t, publicKey, senderPublic)
		rotated := got.PrivateKey()
		rotated.Ciphertext = "rotation fixture"
		require.NoError(t, got.RotateAndActivate("new public key", &rotated, key, sender))
		saved, err = s.SaveRotatedKeys(ctx, got)
		require.NoError(t, err)
		require.Equal(t, "new public key", saved.Record().PublicKey)
		require.Equal(t, rotated, saved.PrivateKey())
		saved.Deactivate()
		saved, err = s.SaveActivation(ctx, saved)
		require.NoError(t, err)
		require.False(t, saved.Record().Active)
		require.Nil(t, saved.Record().Ciphertext)
		require.Nil(t, saved.Record().Nonce)
		require.Equal(t, sender, *saved.Record().SenderID)
	})
}

func newBot(t *testing.T, projectID string) *models.Bot {
	t.Helper()
	bot, err := models.New(projectID, models.DefaultName, "public key", &models.PrivateKey{
		Ciphertext: "ciphertext fixture", IV: "iv fixture", Tag: "tag fixture", Algorithm: "aes-256-gcm", Encoding: "base64",
	})
	require.NoError(t, err)
	return bot
}
