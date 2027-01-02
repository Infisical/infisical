package auditlogstreamtest

import (
	"context"
	"encoding/json"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/stretchr/testify/require"

	"github.com/infisical/api/internal/domain/platform/auditlogstream/models"
	"github.com/infisical/api/internal/domain/platform/auditlogstream/store"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

// RunStoreContract checks a Store; newOrg returns the id of an organization streams can belong to.
func RunStoreContract(t *testing.T, s store.Store, newOrg func(t *testing.T) uuid.UUID) {
	t.Helper()
	ctx := context.Background()
	newStream := func(t *testing.T, orgID uuid.UUID, filters string) *models.Stream {
		t.Helper()
		restored, err := models.RestoreFilters(json.RawMessage(filters))
		require.NoError(t, err)
		stream, err := s.Insert(ctx, models.NewStream(&models.NewStreamInput{
			OrgID: orgID, Provider: models.ProviderDatadog, EncryptedCredentials: []byte("sealed"), Filters: restored, Now: time.Now(),
		}))
		require.NoError(t, err)
		return stream
	}

	t.Run("insert then find returns the stream as stored", func(t *testing.T) {
		org := newOrg(t)
		created := newStream(t, org, `{"products":["pam"],"pamSessionActivity":{"includeOutput":true}}`)
		require.Equal(t, models.ModeBatch, created.Mode())
		require.False(t, created.CreatedAt().IsZero())

		found, err := s.FindByID(ctx, created.ID(), pgtx.Primary)
		require.NoError(t, err)
		require.Equal(t, org, found.OrgID())
		require.Equal(t, models.ProviderDatadog, found.Provider())
		require.Equal(t, []byte("sealed"), found.EncryptedCredentials())
		require.Equal(t, []models.Product{models.ProductPAM}, found.Filters().Products())
		require.True(t, found.Filters().SessionActivity().IncludeOutput)

		locked, err := s.FindByIDForUpdate(ctx, created.ID())
		require.NoError(t, err)
		require.Equal(t, created.ID(), locked.ID())
	})

	t.Run("no filters stay absent", func(t *testing.T) {
		created := newStream(t, newOrg(t), "")
		found, err := s.FindByID(ctx, created.ID(), pgtx.Primary)
		require.NoError(t, err)
		require.Nil(t, found.Filters().JSON())
	})

	t.Run("a missing stream is nil everywhere", func(t *testing.T) {
		missing := uuid.New()
		found, err := s.FindByID(ctx, missing, pgtx.Primary)
		require.NoError(t, err)
		require.Nil(t, found)
		deleted, err := s.DeleteByID(ctx, missing)
		require.NoError(t, err)
		require.Nil(t, deleted)
		ghost := models.NewStream(&models.NewStreamInput{OrgID: newOrg(t), Provider: models.ProviderCustom, EncryptedCredentials: []byte("x"), Now: time.Now()})
		updated, err := s.Update(ctx, ghost)
		require.NoError(t, err)
		require.Nil(t, updated)
		edge, err := s.MarkFailing(ctx, missing, "down")
		require.NoError(t, err)
		require.Nil(t, edge)
		require.NoError(t, s.ClearFailing(ctx, missing))
	})

	t.Run("list is scoped to the organizations asked for", func(t *testing.T) {
		orgA, orgB, orgC := newOrg(t), newOrg(t), newOrg(t)
		a1, a2, b := newStream(t, orgA, ""), newStream(t, orgA, ""), newStream(t, orgB, "")
		newStream(t, orgC, "")

		ids := func(streams []*models.Stream) []uuid.UUID {
			out := make([]uuid.UUID, 0, len(streams))
			for _, stream := range streams {
				out = append(out, stream.ID())
			}
			return out
		}
		inA, err := s.ListByOrg(ctx, orgA, pgtx.Primary)
		require.NoError(t, err)
		require.ElementsMatch(t, []uuid.UUID{a1.ID(), a2.ID()}, ids(inA))
		inAB, err := s.ListByOrgIDs(ctx, []uuid.UUID{orgA, orgB}, pgtx.Primary)
		require.NoError(t, err)
		require.ElementsMatch(t, []uuid.UUID{a1.ID(), a2.ID(), b.ID()}, ids(inAB))
		none, err := s.ListByOrgIDs(ctx, nil, pgtx.Primary)
		require.NoError(t, err)
		require.Empty(t, none)
	})

	t.Run("failing is marked once and an update clears it", func(t *testing.T) {
		created := newStream(t, newOrg(t), "")
		edge, err := s.MarkFailing(ctx, created.ID(), "first")
		require.NoError(t, err)
		require.NotNil(t, edge)
		again, err := s.MarkFailing(ctx, created.ID(), "second")
		require.NoError(t, err)
		require.Nil(t, again)

		failing, err := s.FindByID(ctx, created.ID(), pgtx.Primary)
		require.NoError(t, err)
		require.NotNil(t, failing.FailingSince())
		require.Equal(t, "second", *failing.LastDeliveryError())

		updated, err := s.Update(ctx, failing.Reconfigure(&models.Change{EncryptedCredentials: []byte("new")}))
		require.NoError(t, err)
		require.Nil(t, updated.FailingSince())
		require.Nil(t, updated.LastDeliveryError())
		require.Equal(t, []byte("new"), updated.EncryptedCredentials())

		_, err = s.MarkFailing(ctx, created.ID(), "third")
		require.NoError(t, err)
		require.NoError(t, s.ClearFailing(ctx, created.ID()))
		healthy, err := s.FindByID(ctx, created.ID(), pgtx.Primary)
		require.NoError(t, err)
		require.Nil(t, healthy.FailingSince())
		require.Nil(t, healthy.LastDeliveryError())
	})

	t.Run("delete returns the stream and removes it", func(t *testing.T) {
		created := newStream(t, newOrg(t), "")
		deleted, err := s.DeleteByID(ctx, created.ID())
		require.NoError(t, err)
		require.Equal(t, created.ID(), deleted.ID())
		found, err := s.FindByID(ctx, created.ID(), pgtx.Primary)
		require.NoError(t, err)
		require.Nil(t, found)
	})
}
