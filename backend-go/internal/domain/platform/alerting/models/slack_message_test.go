package models

import (
	"testing"

	"github.com/stretchr/testify/require"
)

func TestSlackMessageAttachmentAndBuffers(t *testing.T) {
	input := &AttachedSlackMessage{AlertID: "alert", AlertChannelID: "channel", EncryptedMessage: []byte{1}}
	message := NewSlackMessage(input)
	require.False(t, message.IsDetached())
	r := message.Record()
	require.Equal(t, "alert", *r.AlertID)
	require.Equal(t, "channel", *r.AlertChannelID)
	require.Nil(t, r.DetachedEncryptedConfig)
	r.AlertID = nil
	r.AlertChannelID = nil
	require.False(t, RestoreSlackMessage(&r).IsDetached())
	r.DetachedEncryptedConfig = []byte{2}
	r.DetachedProjectID = new("project")
	detached := RestoreSlackMessage(&r)
	require.True(t, detached.IsDetached())
	require.Equal(t, r, detached.Record())
	r.DetachedEncryptedConfig[0] = 3
	output := detached.Record()
	output.DetachedEncryptedConfig[0] = 4
	output.EncryptedMessage[0] = 5
	input.EncryptedMessage[0] = 6
	require.Equal(t, []byte{1}, message.Record().EncryptedMessage)
	require.Equal(t, []byte{1}, detached.Record().EncryptedMessage)
	require.Equal(t, []byte{2}, detached.Record().DetachedEncryptedConfig)
}
