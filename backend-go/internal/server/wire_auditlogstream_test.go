package server

import (
	"encoding/json"
	"testing"

	"github.com/stretchr/testify/require"

	streammodels "github.com/infisical/api/internal/domain/platform/auditlogstream/models"
)

func TestPamSessionActivityEvents_PrepareForDelivery(t *testing.T) {
	events := pamSessionActivityEvents{}
	command := json.RawMessage(`{"id":"e1","eventType":"pam-session-activity-command","eventMetadata":{"command":"ls","output":"secret","body":"b"}}`)
	output := json.RawMessage(`{"id":"e2","eventType":"pam-session-activity-output","eventMetadata":{"output":"secret"}}`)
	response := json.RawMessage(`{"id":"e3","eventType":"pam-session-activity-response","eventMetadata":{}}`)
	plain := json.RawMessage(`{"id":"e4","eventType":"pam-session-activity-command","eventMetadata":{"command":"ls"}}`)

	require.True(t, events.IsActivityEvent(command))
	require.False(t, events.IsActivityEvent(json.RawMessage(`{"eventType":"get-secrets"}`)))
	require.False(t, events.IsActivityEvent(json.RawMessage(`{"eventType":5}`)))

	_, send := events.PrepareForDelivery(command, nil)
	require.False(t, send, "a stream that turned session activity off receives none")

	withOutput := &streammodels.SessionActivityOption{IncludeOutput: true}
	prepared, send := events.PrepareForDelivery(output, withOutput)
	require.True(t, send)
	require.Equal(t, string(output), string(prepared))

	withoutOutput := &streammodels.SessionActivityOption{IncludeOutput: false}
	for _, withheld := range []json.RawMessage{output, response, json.RawMessage(`not json`)} {
		_, send = events.PrepareForDelivery(withheld, withoutOutput)
		require.False(t, send)
	}
	prepared, send = events.PrepareForDelivery(command, withoutOutput)
	require.True(t, send)
	require.JSONEq(t, `{"id":"e1","eventType":"pam-session-activity-command","eventMetadata":{"command":"ls"}}`, string(prepared))
	prepared, send = events.PrepareForDelivery(plain, withoutOutput)
	require.True(t, send)
	require.Equal(t, string(plain), string(prepared))
}
