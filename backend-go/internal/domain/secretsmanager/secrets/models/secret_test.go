package models_test

import (
	"strings"
	"testing"

	"github.com/google/uuid"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"github.com/infisical/api/internal/domain/secretsmanager/secrets/models"
)

func TestValidateName(t *testing.T) {
	name, err := models.ValidateName("  DB_URL ")
	require.NoError(t, err)
	assert.Equal(t, "DB_URL", name)

	for input, message := range map[string]string{
		"   ":                    "Secret name is required",
		"A:B":                    "Secret name cannot contain colon or forward slash.",
		"A/B":                    "Secret name cannot contain colon or forward slash.",
		strings.Repeat("é", 501): "Secret name must be 500 or fewer characters",
	} {
		_, err := models.ValidateName(input)
		require.Error(t, err, input)
		assert.Contains(t, err.Error(), message)
	}
	_, err = models.ValidateName(strings.Repeat("é", 500))
	assert.NoError(t, err, "length counts code points, not bytes")
}

func TestNew_Invariants(t *testing.T) {
	user := uuid.New()
	folder := uuid.New()
	secret, err := models.New(models.NewInput{Key: "A", Type: models.TypeShared, FolderID: folder})
	require.NoError(t, err)
	assert.Equal(t, 1, secret.Record().Version)

	_, err = models.New(models.NewInput{Key: "A", Type: models.TypePersonal, FolderID: folder})
	assert.ErrorContains(t, err, "Must be user to create personal secret")
	_, err = models.New(models.NewInput{Key: "A", Type: models.TypeShared, UserID: &user, FolderID: folder})
	assert.Error(t, err)
	_, err = models.New(models.NewInput{Key: "A", Type: "other", FolderID: folder})
	assert.Error(t, err)
	_, err = models.New(models.NewInput{Key: "A", Type: models.TypeShared})
	assert.Error(t, err)
	note := strings.Repeat("n", 1025)
	_, err = models.New(models.NewInput{Key: "A", Type: models.TypeShared, FolderID: folder, ReminderNote: &note})
	assert.ErrorContains(t, err, "Secret reminder note cannot exceed 1024 characters")
}

func TestApply_BumpsVersionAndKeepsUnsetFields(t *testing.T) {
	blind := "b1"
	secret, err := models.New(models.NewInput{
		Key: "A", Type: models.TypeShared, FolderID: uuid.New(), EncryptedValue: []byte("v1"),
		EncryptedComment: []byte("c1"), ValueBlindIndex: &blind, TagIDs: []uuid.UUID{uuid.New()},
	})
	require.NoError(t, err)
	require.NoError(t, secret.Apply(models.Change{EncryptedComment: []byte("c2")}))
	rec := secret.Record()
	assert.Equal(t, 2, rec.Version)
	assert.Equal(t, "v1", string(rec.EncryptedValue))
	assert.Equal(t, &blind, rec.ValueBlindIndex)
	assert.Equal(t, "c2", string(rec.EncryptedComment))
	assert.Len(t, rec.TagIDs, 1)

	bad := "B/C"
	assert.Error(t, secret.Apply(models.Change{Key: &bad}))
	assert.Equal(t, 2, secret.Record().Version, "rejected change leaves the secret unchanged")
	assert.Equal(t, "A", secret.Record().Key)
}
