package models_test

import (
	"testing"

	"github.com/google/uuid"
	"github.com/stretchr/testify/require"

	"github.com/infisical/api/internal/domain/platform/projectkey/models"
)

func TestNewKey(t *testing.T) {
	sender, receiver := uuid.New(), uuid.NewString()
	got, err := models.New("project", receiver, sender, "", "")
	require.NoError(t, err)
	require.Equal(t, &sender, got.Record().SenderID)
	require.Equal(t, receiver, got.Record().ReceiverID)
	_, err = models.New("project", "", sender, "", "")
	require.Error(t, err)
	_, err = models.New("", receiver, sender, "", "")
	require.Error(t, err)
	_, err = models.New("project", receiver, uuid.Nil, "", "")
	require.Error(t, err)
}
