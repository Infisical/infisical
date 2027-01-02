package models

import (
	"slices"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/platform/errutil"
)

type ChannelRecord struct {
	ID string
	Scope
	Creator
	Name                  string
	Type                  ChannelType
	EncryptedConfig       []byte
	WorkflowIntegrationID *string
	Enabled               bool
	Recipients            []Recipient
	CreatedAt             time.Time
	UpdatedAt             time.Time
}

type Channel struct {
	rec                ChannelRecord
	recipientsReplaced bool
}

func NewChannel(in *ChannelRecord, enabled *bool) (*Channel, error) {
	if err := AssertRecipientsFit(in.Type, RestoreRecipients(in.Recipients)); err != nil {
		return nil, err
	}
	return newChannel(in, enabled), nil
}
func newChannel(in *ChannelRecord, enabled *bool) *Channel {
	rec := *in
	rec.ID = uuid.NewString()
	rec.CreatedAt = time.Now()
	rec.UpdatedAt = rec.CreatedAt
	rec.Enabled = enabled == nil || *enabled
	return RestoreChannel(&rec)
}
func RestoreChannel(r *ChannelRecord) *Channel {
	rec := *r
	rec.ProjectID = copyPtr(r.ProjectID)
	rec.ActorID = copyPtr(r.ActorID)
	rec.EncryptedConfig = slices.Clone(r.EncryptedConfig)
	rec.WorkflowIntegrationID = copyPtr(r.WorkflowIntegrationID)
	rec.Recipients = slices.Clone(r.Recipients)
	return &Channel{rec: rec}
}
func AssertRecipientsFit(typ ChannelType, recipients Recipients) error {
	if typ.Directed() && recipients.Size() == 0 {
		return errutil.BadRequest("%s channels require at least one recipient", typ)
	}
	if !typ.Directed() && recipients.Size() > 0 {
		return errutil.BadRequest("%s channels do not take recipients", typ)
	}
	return nil
}
func (c *Channel) ID() string                  { return c.rec.ID }
func (c *Channel) IsDirected() bool            { return c.rec.Type.Directed() }
func (c *Channel) Record() ChannelRecord       { return RestoreChannel(&c.rec).rec }
func (c *Channel) HasReplacedRecipients() bool { return c.recipientsReplaced }
func (c *Channel) Rename(name string)          { c.rec.Name = name }
func (c *Channel) Enable()                     { c.rec.Enabled = true }
func (c *Channel) Disable()                    { c.rec.Enabled = false }
func (c *Channel) ChangeConfig(config []byte, integrationID *string) {
	c.rec.EncryptedConfig = slices.Clone(config)
	c.rec.WorkflowIntegrationID = copyPtr(integrationID)
}
func (c *Channel) ReplaceRecipients(recipients Recipients) error {
	if err := AssertRecipientsFit(c.rec.Type, recipients); err != nil {
		return err
	}
	c.rec.Recipients = recipients.Records()
	c.recipientsReplaced = true
	return nil
}
func (c *Channel) Copy() *Channel { return newChannel(&c.rec, &c.rec.Enabled) }
