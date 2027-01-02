package models_test

import (
	"encoding/json"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/stretchr/testify/require"

	"github.com/infisical/api/internal/domain/platform/auditlogstream/models"
)

func filters(t *testing.T, raw string) models.Filters {
	t.Helper()
	f, err := models.RestoreFilters(json.RawMessage(raw))
	require.NoError(t, err)
	return f
}

func TestFilters_NoProductsMatchesEveryLog(t *testing.T) {
	for _, raw := range []string{"", "null", "{}", `{"products":[]}`} {
		f := filters(t, raw)
		require.False(t, f.HasProductFilter())
		require.True(t, f.Matches(models.ProductPAM))
		require.True(t, f.Matches(""))
		require.False(t, f.ReceivesSessionActivity())
	}
}

func TestFilters_ProductFilterExcludesOtherProductsAndUnknownProjects(t *testing.T) {
	f := filters(t, `{"products":["pam","organization"]}`)
	require.True(t, f.Matches(models.ProductPAM))
	require.True(t, f.Matches(models.ProductOrganization))
	require.False(t, f.Matches(models.ProductKMS))
	require.False(t, f.Matches(""))
}

func TestFilters_KeepTheStoredJSONAsRead(t *testing.T) {
	raw := `{"products":[],"pamSessionActivity":null,"future":1}`
	require.JSONEq(t, raw, string(filters(t, raw).JSON()))
	require.Nil(t, filters(t, "null").JSON())
	require.True(t, filters(t, `{"pamSessionActivity":{"includeOutput":true}}`).SessionActivity().IncludeOutput)
}

func TestProductOf(t *testing.T) {
	types := map[string]string{"p1": "kms"}
	require.Equal(t, models.ProductOrganization, models.ProductOf("", types))
	require.Equal(t, models.ProductKMS, models.ProductOf("p1", types))
	require.Equal(t, models.Product(""), models.ProductOf("gone", types))
}

func TestStream_NewStreamsBatchAndStartHealthy(t *testing.T) {
	s := models.NewStream(&models.NewStreamInput{OrgID: uuid.New(), Provider: models.ProviderDatadog, EncryptedCredentials: []byte("c"), Now: time.Now()})
	require.Equal(t, models.ModeBatch, s.Mode())
	require.Nil(t, s.FailingSince())
	require.NoError(t, s.AssertProvider(models.ProviderDatadog))
	require.EqualError(t, s.AssertProvider(models.ProviderSplunk), "Audit Log Stream with ID '"+s.ID().String()+"' is not for provider 'splunk'")
}

func TestStream_ModeOnlyUpgradesToBatch(t *testing.T) {
	failing, message := time.Now(), "down"
	single, err := models.RestoreStream(&models.Record{ID: uuid.New(), Provider: "custom", Mode: "single", FailingSince: &failing, LastDeliveryError: &message})
	require.NoError(t, err)
	require.NoError(t, single.AssertModeChange(models.ModeSingle))
	require.NoError(t, single.AssertModeChange(models.ModeBatch))

	kept := single.Reconfigure(&models.Change{EncryptedCredentials: []byte("n")})
	require.Equal(t, models.ModeSingle, kept.Mode())
	require.Nil(t, kept.FailingSince())
	require.Nil(t, kept.LastDeliveryError())
	require.NotNil(t, single.FailingSince(), "the original is untouched")

	batch := single.Reconfigure(&models.Change{EncryptedCredentials: []byte("n"), Mode: models.ModeBatch})
	require.EqualError(t, batch.AssertModeChange(models.ModeSingle), "Audit Log Stream cannot be switched from batch delivery back to single delivery")
	require.NoError(t, batch.AssertModeChange(""))
}

func TestStream_ReconfigureKeepsOrReplacesFilters(t *testing.T) {
	s, err := models.RestoreStream(&models.Record{ID: uuid.New(), Provider: "custom", Mode: "batch", Filters: json.RawMessage(`{"products":["pam"]}`)})
	require.NoError(t, err)
	require.True(t, s.Reconfigure(&models.Change{}).Filters().HasProductFilter())
	cleared := models.Filters{}
	require.Nil(t, s.Reconfigure(&models.Change{Filters: &cleared}).Filters().JSON())
}
