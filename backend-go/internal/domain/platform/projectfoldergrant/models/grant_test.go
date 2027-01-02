package models_test

import (
	"testing"

	"github.com/google/uuid"
	"github.com/stretchr/testify/require"

	"github.com/infisical/api/internal/domain/platform/projectfoldergrant/models"
)

func TestGrant(t *testing.T) {
	folder := uuid.New()
	g, err := models.New("source", folder, "target")
	require.NoError(t, err)
	require.True(t, g.IsFrom("source"))
	require.False(t, g.IsFrom("target"))
	require.Equal(t, folder, g.Record().SourceFolderID)
	_, err = models.New("source", folder, "source")
	require.ErrorContains(t, err, "Source and target project cannot be the same")
	require.Equal(t, "/", models.CanonicalPath(""))
	require.Equal(t, "/one/two", models.CanonicalPath("//one//two//"))
}
