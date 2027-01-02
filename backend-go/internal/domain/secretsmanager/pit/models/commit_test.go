package models_test

import (
	"testing"

	"github.com/stretchr/testify/require"

	"github.com/infisical/api/internal/domain/secretsmanager/pit/models"
)

func TestSummarize(t *testing.T) {
	got := models.Summarize([]models.ChangeCount{
		{ChangeType: models.ChangeAdd, SecretCount: 2, TotalCount: 2},
		{ChangeType: models.ChangeAdd, IsUpdate: true, SecretCount: 1, FolderCount: 1, TotalCount: 2},
		{ChangeType: models.ChangeDelete, IsUpdate: true, FolderCount: 3, TotalCount: 3},
	})
	require.Equal(t, models.Summary{SecretCount: 3, FolderCount: 4, AddedCount: 2, UpdatedCount: 2, DeletedCount: 3}, got)
	require.Equal(t, models.Summary{}, models.Summarize(nil))
}
