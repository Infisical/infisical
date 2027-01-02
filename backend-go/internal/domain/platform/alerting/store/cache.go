package store

import (
	"context"
	"encoding/json"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/platform/alerting/models"
)

type CooldownKeys interface {
	SetItemWithExpiryNX(context.Context, string, time.Duration, string) (bool, error)
	TTL(context.Context, string) (int64, error)
}

type ChannelTestCooldown struct{ keys CooldownKeys }

func NewChannelTestCooldown(keys CooldownKeys) *ChannelTestCooldown {
	return &ChannelTestCooldown{keys: keys}
}

func (c *ChannelTestCooldown) Claim(ctx context.Context, orgID, actorID string, typ models.ChannelType) (bool, int64, error) {
	const seconds = 60
	key := "alert-channel-test-cooldown:" + orgID + ":" + actorID + ":" + string(typ)
	claimed, err := c.keys.SetItemWithExpiryNX(ctx, key, seconds*time.Second, "1")
	if err != nil || claimed {
		return claimed, 0, err
	}
	ttl, err := c.keys.TTL(ctx, key)
	if err != nil {
		return false, 0, err
	}
	if ttl <= 0 {
		ttl = seconds
	}
	return false, ttl, nil
}

type CursorKeys interface {
	GetItemPrimary(context.Context, string) (string, bool, error)
	SetItemWithExpiry(context.Context, string, time.Duration, string) error
	DeleteItem(context.Context, string) (int64, error)
}

type RecipientSweepCursor struct{ keys CursorKeys }

func NewRecipientSweepCursor(keys CursorKeys) *RecipientSweepCursor {
	return &RecipientSweepCursor{keys: keys}
}

const cursorKey = "alert-recipient-sweep-cursor"

type cursorData struct {
	ChannelID string  `json:"channelId"`
	UserID    *string `json:"userId"`
}

func (c *RecipientSweepCursor) Load(ctx context.Context) (*RecipientPosition, error) {
	raw, found, err := c.keys.GetItemPrimary(ctx, cursorKey)
	if err != nil || !found {
		return nil, err
	}
	var data cursorData
	if !isCursor(raw, &data) {
		return nil, nil
	}
	return &RecipientPosition{ChannelID: data.ChannelID, UserID: *data.UserID}, nil
}

func isCursor(raw string, data *cursorData) bool {
	return json.Unmarshal([]byte(raw), data) == nil && data.UserID != nil && uuid.Validate(data.ChannelID) == nil
}

func (c *RecipientSweepCursor) Save(ctx context.Context, position *RecipientPosition) error {
	if position == nil {
		_, err := c.keys.DeleteItem(ctx, cursorKey)
		return err
	}
	data, err := json.Marshal(cursorData{ChannelID: position.ChannelID, UserID: &position.UserID})
	if err != nil {
		return err
	}
	return c.keys.SetItemWithExpiry(ctx, cursorKey, 7*24*time.Hour, string(data))
}
