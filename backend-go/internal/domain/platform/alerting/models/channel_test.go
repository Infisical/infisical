package models

import (
	"testing"

	"github.com/stretchr/testify/require"
)

func TestChannelCreationAndEdits(t *testing.T) {
	in := &ChannelRecord{Type: ChannelEmail, EncryptedConfig: []byte{1}}
	_, err := NewChannel(in, nil)
	require.ErrorContains(t, err, "require at least one recipient")
	in.Type = ChannelWebhook
	webhook, err := NewChannel(in, nil)
	require.NoError(t, err)
	require.False(t, webhook.IsDirected())
	require.True(t, webhook.Record().Enabled)
	recipients := RestoreRecipients([]Recipient{{PrincipalUser, "u"}})
	require.ErrorContains(t, webhook.ReplaceRecipients(recipients), "do not take recipients")
	in.Recipients = recipients.Records()
	_, err = NewChannel(in, nil)
	require.ErrorContains(t, err, "do not take recipients")
	in.Type = ChannelEmail
	email, err := NewChannel(in, nil)
	require.NoError(t, err)
	require.True(t, email.IsDirected())
	rec := email.Record()
	require.Equal(t, rec, RestoreChannel(&rec).Record())
	rec.EncryptedConfig[0] = 2
	require.Equal(t, []byte{1}, email.Record().EncryptedConfig)
	email.Rename("updated")
	email.ChangeConfig([]byte{3}, new("integration"))
	email.Disable()
	require.False(t, email.HasReplacedRecipients())
	require.Equal(t, "updated", email.Record().Name)
	require.Equal(t, []byte{3}, email.Record().EncryptedConfig)
	require.Equal(t, "integration", *email.Record().WorkflowIntegrationID)
	require.False(t, email.Record().Enabled)
	require.ErrorContains(t, email.ReplaceRecipients(Recipients{}), "require at least")
	require.False(t, email.HasReplacedRecipients())
	require.NoError(t, email.ReplaceRecipients(RestoreRecipients([]Recipient{{PrincipalGroup, "g"}})))
	require.True(t, email.HasReplacedRecipients())
	require.Equal(t, []Recipient{{PrincipalGroup, "g"}}, email.Record().Recipients)
	clone := email.Copy()
	require.NotEqual(t, email.ID(), clone.ID())
	got, want := clone.Record(), email.Record()
	got.ID, got.CreatedAt, got.UpdatedAt = want.ID, want.CreatedAt, want.UpdatedAt
	require.Equal(t, want, got)
	require.False(t, clone.HasReplacedRecipients())
	email.Enable()
	require.True(t, email.Record().Enabled)
}
