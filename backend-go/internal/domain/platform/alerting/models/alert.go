package models

import (
	"encoding/json"
	"slices"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/platform/errutil"
)

type Scope struct {
	OrgID     string
	ProjectID *string
}
type Creator struct {
	ActorID   *string
	ActorType string
}
type AlertRecord struct {
	ID string
	Scope
	Creator
	ResourceType string
	ResourceID   *string
	EventType    string
	TriggerType  TriggerType
	Name         string
	Description  *string
	Condition    json.RawMessage
	Enabled      bool
	ChannelIDs   []string
	CreatedAt    time.Time
	UpdatedAt    time.Time
}

type Alert struct{ rec AlertRecord }

func NewAlert(in *AlertRecord, enabled *bool) (*Alert, error) {
	if err := AssertChannelCount(len(in.ChannelIDs)); err != nil {
		return nil, err
	}
	rec := *in
	rec.ID = uuid.NewString()
	rec.CreatedAt = time.Now()
	rec.UpdatedAt = rec.CreatedAt
	rec.Enabled = enabled == nil || *enabled
	return RestoreAlert(&rec), nil
}

func RestoreAlert(r *AlertRecord) *Alert {
	rec := *r
	rec.ProjectID = copyPtr(r.ProjectID)
	rec.ActorID = copyPtr(r.ActorID)
	rec.ResourceID = copyPtr(r.ResourceID)
	rec.Description = copyPtr(r.Description)
	rec.Condition = slices.Clone(r.Condition)
	rec.ChannelIDs = slices.Clone(r.ChannelIDs)
	return &Alert{rec: rec}
}

func copyPtr[T any](p *T) *T {
	if p == nil {
		return nil
	}
	return new(*p)
}

func AssertChannelCount(count int) error {
	switch {
	case count <= 0:
		return errutil.BadRequest("At least one channel is required")
	case count > MaxChannelsPerAlert:
		return errutil.BadRequest("An alert can have at most %d channels, and this would leave it with %d", MaxChannelsPerAlert, count)
	default:
		return nil
	}
}
func (a *Alert) ID() string                                { return a.rec.ID }
func (a *Alert) ChannelIDs() []string                      { return slices.Clone(a.rec.ChannelIDs) }
func (a *Alert) IsScopeWide() bool                         { return a.rec.ResourceID == nil }
func (a *Alert) Record() AlertRecord                       { return RestoreAlert(&a.rec).rec }
func (a *Alert) Rename(name string)                        { a.rec.Name = name }
func (a *Alert) Describe(description *string)              { a.rec.Description = copyPtr(description) }
func (a *Alert) ChangeCondition(condition json.RawMessage) { a.rec.Condition = slices.Clone(condition) }
func (a *Alert) Enable()                                   { a.rec.Enabled = true }
func (a *Alert) Disable()                                  { a.rec.Enabled = false }
func (a *Alert) ReplaceChannels(ids []string) error {
	if err := AssertChannelCount(len(ids)); err != nil {
		return err
	}
	seen := make(map[string]struct{}, len(ids))
	for _, id := range ids {
		if _, ok := seen[id]; ok {
			return errutil.BadRequest("A channel can only be attached to an alert once")
		}
		seen[id] = struct{}{}
	}
	a.rec.ChannelIDs = slices.Clone(ids)
	return nil
}
func (a *Alert) AssertUnchangedSince(updatedAt time.Time) error {
	if a.rec.UpdatedAt.UnixMilli() != updatedAt.UnixMilli() {
		return errutil.Conflict("This alert was changed while you were saving it. Reload and try again.")
	}
	return nil
}
func (a *Alert) CopyTo(resourceID string, channelIDs []string) (*Alert, error) {
	rec := a.rec
	rec.ResourceID = &resourceID
	rec.ChannelIDs = channelIDs
	return NewAlert(&rec, &a.rec.Enabled)
}
