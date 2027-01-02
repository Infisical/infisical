package store

import (
	"context"
	"errors"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/stretchr/testify/require"

	"github.com/infisical/api/internal/domain/platform/alerting/models"
	"github.com/infisical/api/internal/platform/keystore"
)

func TestChannelTestCooldown(t *testing.T) {
	ctx := t.Context()
	now := time.Now()
	cooldown := NewChannelTestCooldown(keystore.NewMemoryKeyStoreWithClock(func() time.Time { return now }))
	claimed, wait, err := cooldown.Claim(ctx, "org", "actor", models.ChannelEmail)
	require.NoError(t, err)
	require.True(t, claimed)
	require.Zero(t, wait)
	now = now.Add(10 * time.Second)
	claimed, wait, err = cooldown.Claim(ctx, "org", "actor", models.ChannelEmail)
	require.NoError(t, err)
	require.False(t, claimed)
	require.EqualValues(t, 50, wait)
	for _, tc := range []struct {
		org, actor string
		typ        models.ChannelType
	}{
		{"other", "actor", models.ChannelEmail}, {"org", "other", models.ChannelEmail}, {"org", "actor", models.ChannelSlack},
	} {
		claimed, _, err = cooldown.Claim(ctx, tc.org, tc.actor, tc.typ)
		require.NoError(t, err)
		require.True(t, claimed)
	}
	now = now.Add(50 * time.Second)
	claimed, _, err = cooldown.Claim(ctx, "org", "actor", models.ChannelEmail)
	require.NoError(t, err)
	require.True(t, claimed)
}

func TestRecipientSweepCursor(t *testing.T) {
	ctx := t.Context()
	now := time.Now()
	keys := keystore.NewMemoryKeyStoreWithClock(func() time.Time { return now })
	cursor := NewRecipientSweepCursor(keys)
	position, err := cursor.Load(ctx)
	require.NoError(t, err)
	require.Nil(t, position)
	want := &RecipientPosition{ChannelID: uuid.NewString(), UserID: "some user"}
	require.NoError(t, cursor.Save(ctx, want))
	position, err = cursor.Load(ctx)
	require.NoError(t, err)
	require.Equal(t, want, position)
	require.NoError(t, cursor.Save(ctx, nil))
	position, err = cursor.Load(ctx)
	require.NoError(t, err)
	require.Nil(t, position)
	for _, value := range []string{`not json`, `{"channelId":"not UUID","userId":"user"}`, `{"channelId":"` + want.ChannelID + `"}`} {
		require.NoError(t, keys.SetItem(ctx, cursorKey, value))
		position, err = cursor.Load(ctx)
		require.NoError(t, err)
		require.Nil(t, position)
	}
	require.NoError(t, cursor.Save(ctx, want))
	now = now.Add(7 * 24 * time.Hour)
	position, err = cursor.Load(ctx)
	require.NoError(t, err)
	require.Nil(t, position)
	bad := NewRecipientSweepCursor(unavailableCursor{keys})
	_, err = bad.Load(ctx)
	require.ErrorContains(t, err, "unavailable")
}

type unavailableCursor struct{ CursorKeys }

func (unavailableCursor) GetItemPrimary(context.Context, string) (string, bool, error) {
	return "", false, errors.New("unavailable")
}
