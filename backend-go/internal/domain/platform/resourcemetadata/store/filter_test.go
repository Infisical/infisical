package store_test

import (
	"testing"

	"github.com/jackc/pgx/v5"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"github.com/infisical/api/internal/domain/platform/resourcemetadata/models"
	"github.com/infisical/api/internal/domain/platform/resourcemetadata/store"
)

func TestHasMetadataSQL_OneExistsPerFilterValueOnlyWhenGiven(t *testing.T) {
	value := "platform"
	args := pgx.NamedArgs{}
	sql, err := store.HasMetadataSQL(models.OwnerCertificate, "certificates.id",
		[]store.KeyFilter{{Key: "team", Value: &value}, {Key: "owner"}}, args)
	require.NoError(t, err)
	assert.Equal(t, `(EXISTS (SELECT 1 FROM resource_metadata WHERE resource_metadata."certificateId" = certificates.id`+
		` AND resource_metadata.key = @metadataKey0 AND resource_metadata.value = @metadataValue0)`+
		` AND EXISTS (SELECT 1 FROM resource_metadata WHERE resource_metadata."certificateId" = certificates.id`+
		` AND resource_metadata.key = @metadataKey1))`, sql)
	assert.Equal(t, pgx.NamedArgs{"metadataKey0": "team", "metadataValue0": "platform", "metadataKey1": "owner"}, args)
}

func TestHasMetadataSQL_NoFiltersAndUnknownKind(t *testing.T) {
	sql, err := store.HasMetadataSQL(models.OwnerPAMAccount, "a.id", nil, pgx.NamedArgs{})
	require.NoError(t, err)
	assert.Equal(t, "TRUE", sql)
	_, err = store.HasMetadataSQL("nope", "a.id", []store.KeyFilter{{Key: "k"}}, pgx.NamedArgs{})
	require.Error(t, err)
}
