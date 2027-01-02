package handler

import (
	"encoding/json"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/stretchr/testify/require"

	"github.com/infisical/api/internal/domain/secretsmanager/dynamicsecret/models"
)

func wireKeys(t *testing.T, v any) map[string]json.RawMessage {
	t.Helper()
	b, err := json.Marshal(v)
	require.NoError(t, err)
	var keys map[string]json.RawMessage
	require.NoError(t, json.Unmarshal(b, &keys))
	return keys
}

func storedSecret() *models.DynamicSecret {
	return models.Restore(models.Record{
		ID: uuid.New(), Name: "db", Version: 1, Type: models.ProviderTotp, DefaultTTL: "1h",
		FolderID: uuid.New(), CreatedAt: time.Now(), UpdatedAt: time.Now(),
	})
}

func TestMetadataIsOnlyOnJoinedReads(t *testing.T) {
	ds := storedSecret()

	written := wireKeys(t, toDynamicSecret(ds))
	require.NotContains(t, written, "metadata")
	require.Contains(t, written, "gatewayId")

	read := wireKeys(t, toDynamicSecretWithMetadata(ds))
	require.JSONEq(t, `[]`, string(read["metadata"]))
}

func TestLeaseDynamicSecretOmitsGatewayColumns(t *testing.T) {
	keys := wireKeys(t, toLeaseDynamicSecret(storedSecret()))
	for _, absent := range []string{"projectGatewayId", "gatewayId", "usernameTemplate", "gatewayV2Id", "gatewayPoolId", "metadata"} {
		require.NotContains(t, keys, absent)
	}
	require.Contains(t, keys, "revocationFailing")
	require.Contains(t, keys, "maxTTL")
}

func TestProviderTypeNamesFollowTheTSUnionOrder(t *testing.T) {
	names := providerTypeNames()
	require.Len(t, names, len(models.ProviderTypes))
	require.Equal(t, []string{"sql-database", "clickhouse", "cassandra"}, names[:3])
	require.Equal(t, []string{"neon", "planetscale"}, names[len(names)-2:])
}
