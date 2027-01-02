package models

import (
	"slices"
	"time"

	"github.com/google/uuid"
)

type SlackMessageRecord struct {
	ID                      string
	OrgID                   string
	AlertID                 *string
	AlertChannelID          *string
	WorkflowIntegrationID   string
	SlackChannelID          string
	MessageTS               string
	ResourceType            string
	TargetID                string
	EncryptedMessage        []byte
	DetachedEncryptedConfig []byte
	DetachedProjectID       *string
	CreatedAt               time.Time
}
type SlackMessage struct{ rec SlackMessageRecord }

type AttachedSlackMessage struct {
	OrgID                 string
	AlertID               string
	AlertChannelID        string
	WorkflowIntegrationID string
	SlackChannelID        string
	MessageTS             string
	ResourceType          string
	TargetID              string
	EncryptedMessage      []byte
}

func NewSlackMessage(in *AttachedSlackMessage) *SlackMessage {
	return RestoreSlackMessage(&SlackMessageRecord{
		ID: uuid.NewString(), OrgID: in.OrgID, AlertID: &in.AlertID, AlertChannelID: &in.AlertChannelID, WorkflowIntegrationID: in.WorkflowIntegrationID,
		SlackChannelID: in.SlackChannelID, MessageTS: in.MessageTS, ResourceType: in.ResourceType, TargetID: in.TargetID, EncryptedMessage: in.EncryptedMessage, CreatedAt: time.Now(),
	})
}
func RestoreSlackMessage(r *SlackMessageRecord) *SlackMessage {
	rec := *r
	rec.AlertID = copyPtr(r.AlertID)
	rec.AlertChannelID = copyPtr(r.AlertChannelID)
	rec.DetachedProjectID = copyPtr(r.DetachedProjectID)
	rec.EncryptedMessage = slices.Clone(r.EncryptedMessage)
	rec.DetachedEncryptedConfig = slices.Clone(r.DetachedEncryptedConfig)
	return &SlackMessage{rec: rec}
}
func (m *SlackMessage) IsDetached() bool {
	return m.rec.AlertID == nil && m.rec.DetachedEncryptedConfig != nil
}
func (m *SlackMessage) Record() SlackMessageRecord { return RestoreSlackMessage(&m.rec).rec }
