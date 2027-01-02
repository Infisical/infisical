package models

import (
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/stretchr/testify/require"
)

func TestHistoryRecord(t *testing.T) {
	entry := NewHistoryEntry("alert", nil, RunSuccess, nil)
	r := entry.Record()
	_, err := uuid.Parse(r.ID)
	require.NoError(t, err)
	require.Equal(t, "alert", r.AlertID)
	require.Nil(t, r.EventID)
	require.Nil(t, r.TriggeredAt)
	deliveries := []Delivery{{TargetID: "target", ChannelID: new("channel"), ChannelType: ChannelEmail, Status: RunSuccess}}
	entry = NewHistoryEntry("alert", new("event"), RunPartial, deliveries)
	r = entry.Record()
	require.Equal(t, "event", *r.EventID)
	r.TriggeredAt = new(time.Now())
	require.Equal(t, r, RestoreHistoryEntry(&r).Record())
	r.Deliveries[0].TargetID = "bad"
	*deliveries[0].ChannelID = "bad"
	require.Equal(t, "target", entry.Record().Deliveries[0].TargetID)
	require.Equal(t, "channel", *entry.Record().Deliveries[0].ChannelID)
}
