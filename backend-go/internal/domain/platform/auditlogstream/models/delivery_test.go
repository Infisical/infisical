package models_test

import (
	"encoding/json"
	"strings"
	"testing"
	"time"

	"github.com/stretchr/testify/require"

	"github.com/infisical/api/internal/domain/platform/auditlogstream/models"
)

// Cases follow models/stream-delivery.test.ts.

func delivery(attempts int, payload string) *models.Delivery {
	return models.RestoreDelivery(&models.DeliveryRecord{ID: 1, Attempts: attempts, Payload: json.RawMessage(payload)})
}

func TestDelivery_AFailedAttemptRetriesWithBackoffUntilTheAttemptCap(t *testing.T) {
	d := delivery(0, `{}`)
	_, waiting := d.DrawRetryDelay()
	require.False(t, waiting, "nothing to wait for before an attempt")

	d.RecordFailedAttempt("down")
	require.Equal(t, models.OutcomeRetry, d.Outcome())
	require.Equal(t, 1, d.Attempts())
	require.Equal(t, "down", d.LastError())
	delay, waiting := d.DrawRetryDelay()
	require.True(t, waiting)
	require.GreaterOrEqual(t, delay, 30*time.Second)
	require.Less(t, delay, 45*time.Second)

	third := delivery(2, `{}`)
	third.RecordFailedAttempt("down")
	delay, _ = third.DrawRetryDelay()
	require.GreaterOrEqual(t, delay, 120*time.Second)
	require.Less(t, delay, 150*time.Second)

	last := delivery(models.MaxDeliveryAttempts-1, `{}`)
	last.RecordFailedAttempt("still down")
	require.Equal(t, models.OutcomeDropped, last.Outcome())
	require.Equal(t, models.MaxDeliveryAttempts, last.Record().Attempts)
	_, waiting = last.DrawRetryDelay()
	require.False(t, waiting)
}

func TestDelivery_AnExpiredClaimCountsAsAnAttemptAndRetriesAtOnce(t *testing.T) {
	d := delivery(1, `{}`)
	d.ExpireClaim()
	require.Equal(t, models.OutcomeRetry, d.Outcome())
	require.Equal(t, 2, d.Attempts())
	delay, waiting := d.DrawRetryDelay()
	require.True(t, waiting)
	require.Zero(t, delay)

	last := delivery(models.MaxDeliveryAttempts-1, `{}`)
	last.ExpireClaim()
	require.Equal(t, models.OutcomeDropped, last.Outcome())
	require.Equal(t, "The delivery worker stopped during the final delivery attempt.", last.LastError())
}

func TestDelivery_DeliveredClearsTheErrorAndKeepsTheStoredPayload(t *testing.T) {
	d := delivery(1, `{"a":1}`)
	d.RecordFailedAttempt("down")
	d.DeliverAs(json.RawMessage(`{"a":1,"redacted":true}`))
	d.MarkDelivered()
	require.Equal(t, models.OutcomeDelivered, d.Outcome())
	require.Empty(t, d.LastError())
	require.JSONEq(t, `{"a":1,"redacted":true}`, string(d.OutgoingPayload()))
	require.JSONEq(t, `{"a":1}`, string(d.Record().Payload))
}

func TestChunkByBatchLimit(t *testing.T) {
	small := func() *models.Delivery { return delivery(0, `{"k":"v"}`) }
	sizes := func(chunks [][]*models.Delivery) []int {
		out := make([]int, 0, len(chunks))
		for _, chunk := range chunks {
			out = append(out, len(chunk))
		}
		return out
	}

	require.Empty(t, models.ChunkByBatchLimit(nil, models.BatchLimit{MaxLogs: 2, MaxBytes: 100}))
	byCount := models.ChunkByBatchLimit([]*models.Delivery{small(), small(), small(), small(), small()}, models.BatchLimit{MaxLogs: 2, MaxBytes: 1000})
	require.Equal(t, []int{2, 2, 1}, sizes(byCount))

	byBytes := models.ChunkByBatchLimit([]*models.Delivery{small(), small(), small()}, models.BatchLimit{MaxLogs: 10, MaxBytes: 20})
	require.Equal(t, []int{2, 1}, sizes(byBytes))

	oversized := delivery(0, `{"k":"`+strings.Repeat("x", 50)+`"}`)
	alone := models.ChunkByBatchLimit([]*models.Delivery{small(), oversized, small(), small()}, models.BatchLimit{MaxLogs: 10, MaxBytes: 20})
	require.Equal(t, []int{1, 1, 2}, sizes(alone))
	require.Same(t, oversized, alone[1][0])
}
