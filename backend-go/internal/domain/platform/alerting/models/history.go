package models

import (
	"slices"
	"time"

	"github.com/google/uuid"
)

type Delivery struct {
	TargetID    string
	ChannelID   *string
	ChannelType ChannelType
	Status      RunStatus
}

type HistoryRecord struct {
	ID          string
	AlertID     string
	EventID     *string
	Status      RunStatus
	TriggeredAt *time.Time
	Deliveries  []Delivery
}
type HistoryEntry struct{ rec HistoryRecord }

func NewHistoryEntry(alertID string, eventID *string, status RunStatus, deliveries []Delivery) *HistoryEntry {
	return RestoreHistoryEntry(&HistoryRecord{ID: uuid.NewString(), AlertID: alertID, EventID: eventID, Status: status, Deliveries: deliveries})
}
func RestoreHistoryEntry(r *HistoryRecord) *HistoryEntry {
	rec := *r
	rec.Deliveries = slices.Clone(r.Deliveries)
	for i := range rec.Deliveries {
		rec.Deliveries[i].ChannelID = copyPtr(rec.Deliveries[i].ChannelID)
	}
	rec.EventID = copyPtr(r.EventID)
	rec.TriggeredAt = copyPtr(r.TriggeredAt)
	return &HistoryEntry{rec: rec}
}
func (e *HistoryEntry) Record() HistoryRecord { return RestoreHistoryEntry(&e.rec).rec }
