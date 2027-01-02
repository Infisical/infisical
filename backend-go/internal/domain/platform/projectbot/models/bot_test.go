package models_test

import (
	"testing"

	"github.com/google/uuid"
	"github.com/stretchr/testify/require"

	"github.com/infisical/api/internal/domain/platform/projectbot/models"
)

func TestBot_ActivationInvariants(t *testing.T) {
	privateKey := models.PrivateKey{Ciphertext: "private fixture", IV: "iv", Tag: "tag", Algorithm: "aes", Encoding: "base64"}
	_, err := models.New("project", models.DefaultName, "", &privateKey)
	require.Error(t, err)
	bot, err := models.New("project", models.DefaultName, "public", &privateKey)
	require.NoError(t, err)
	before := bot.Record()
	sender := uuid.New()
	require.Error(t, bot.Activate(models.ProjectKey{Nonce: "nonce"}, sender))
	require.Equal(t, before, bot.Record())
	require.Error(t, bot.RotateAndActivate("new public", &privateKey, models.ProjectKey{}, sender))
	require.Equal(t, before, bot.Record())
	require.NoError(t, bot.Activate(models.ProjectKey{Ciphertext: "ciphertext", Nonce: "nonce"}, sender))
	require.True(t, bot.HasActiveKey())
	bot.Deactivate()
	require.False(t, bot.HasActiveKey())
	require.Nil(t, bot.Record().Ciphertext)
	require.Nil(t, bot.Record().Nonce)
	require.Equal(t, sender, *bot.Record().SenderID)
	require.Equal(t, privateKey, bot.PrivateKey())
}
