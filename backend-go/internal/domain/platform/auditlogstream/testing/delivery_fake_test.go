package auditlogstreamtest_test

import (
	"context"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/stretchr/testify/require"

	"github.com/infisical/api/internal/domain/platform/auditlogstream/models"
	"github.com/infisical/api/internal/domain/platform/auditlogstream/store"
	auditlogstreamtest "github.com/infisical/api/internal/domain/platform/auditlogstream/testing"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

func TestFakeDeliveryStore_Contract(t *testing.T) {
	streams := auditlogstreamtest.NewFakeStore()
	deliveries := auditlogstreamtest.NewFakeDeliveryStore(streams)
	auditlogstreamtest.RunDeliveryStoreContract(t, &auditlogstreamtest.DeliveryHarness{
		Store: deliveries,
		Tx:    pgtx.NewInMemoryRunner[store.DeliveryStore](deliveries, deliveries.Snapshot),
		NewStream: func(t *testing.T) store.StreamRef {
			t.Helper()
			stream, err := streams.Insert(context.Background(), models.NewStream(&models.NewStreamInput{
				OrgID: uuid.New(), Provider: models.ProviderDatadog, EncryptedCredentials: []byte("sealed"), Now: time.Now(),
			}))
			require.NoError(t, err)
			return store.StreamRef{StreamID: stream.ID(), OrgID: stream.OrgID(), Provider: string(stream.Provider())}
		},
		DeleteStream: func(t *testing.T, streamID uuid.UUID) {
			t.Helper()
			_, err := streams.DeleteByID(context.Background(), streamID)
			require.NoError(t, err)
		},
		Rows: func(_ *testing.T, streamID uuid.UUID) []auditlogstreamtest.StoredDelivery {
			return deliveries.Rows(streamID)
		},
		Patch: func(_ *testing.T, id int64, patch auditlogstreamtest.DeliveryPatch) { deliveries.Patch(id, patch) },
	})
}
